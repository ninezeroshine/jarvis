// Где лежат код, память и папки проектов (core/paths.ts, core/folders.ts): порядок выбора памяти, правка списка, id тёзок — и
// главное: правила защиты, которые считаются от этих мест. Всё идёт процессами с подменённой домашней папкой, раскладка на
// процесс: пути ядро считает при загрузке, а настоящие папки владельца в проверку не попадают.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { coreOnly, DATA_RULE } from "../commands.ts";
import { Control, LEAD_MD_EXCLUDES } from "../control.ts";
import { foldersView, planFolders, projectDirAt, projectDirProblem, projectId, scanFolders, setPlaces, type FoldersPatch } from "../folders.ts";
import { closedFolder, isSelf, lostMemory, memoryFrom, memoryProblem, paths, pickMemory } from "../paths.ts";
import { CARD_RULE, dataUse, decide, isVaultPath, jarvisPolicy, vaultFileTarget, type PolicyFacts } from "../policy.ts";
import { Worktrees, buildProjects, inJarvisRepo, projectIdFor, worktreeMain } from "../projects.ts";
import { foreignIndex, seedMemory } from "../memory.ts";
import { buildPages } from "../pages.ts";
import { DEFAULT_SETTINGS, loadSettings, saveSettings } from "../schedule.ts";
import { commitPatch, planSettings, storeSettings, type PatchHost } from "../settings-patch.ts";
import { failCode } from "../errors.ts";
import * as tasks from "../tasks.ts";
import { memoryTool } from "../tools/memory.ts";
import { appendEvolutionIdea } from "../tools/lead.ts";
import { CORE_DIR, endTurn, fakeSettings, init as started, jarvisTools, multiSdk, ok, reply, say as spoke, tick } from "./kit.ts";

const LAYOUT = "JARVIS_CHECK_LAYOUT";
const said = (fn: () => unknown): string => {
  try {
    fn();
    return "принято";
  } catch (e) {
    return (e as Error).message;
  }
};

export async function folders() {
  const name = process.env[LAYOUT];
  if (name && name !== LISTS) return void (await guards(name));
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-folders-"));
  const dir = (...p: string[]) => (fs.mkdirSync(path.join(root, ...p), { recursive: true }), path.join(root, ...p));
  try {
    if (!name) return Object.keys(LAYOUTS).forEach((n) => layout(n, dir(n)));
    memoryChoice(dir);
    lists(dir);
    await namesakes(dir);
    await awayDisk(dir);
    await settings(dir);
    await selfConfig();
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

function memoryChoice(dir: (...p: string[]) => string) {
  const home = dir("home"), empty = dir("empty"), repo = dir("repo"), chosen = path.join(dir("own"), "memory");
  fs.writeFileSync(path.join(dir("repo", "agent"), "TASKS.md"), "");
  const file = path.join(home, "settings.json");
  const pick = (code: string, s?: unknown, env = "") => {
    fs.rmSync(file, { force: true });
    if (s !== undefined) fs.writeFileSync(file, typeof s === "string" ? s : JSON.stringify(s));
    const r = pickMemory({ env, file, code, home });
    return [r.dir, r.from, r.problem];
  };
  ok("память: переменная, потом настройка, потом agent/ с памятью в репозитории, потом ~/jarvis-memory", () => {
    assert.deepEqual(pick(repo, { memoryDir: chosen }, path.join(root(dir), "env")), [path.join(root(dir), "env"), "env", null]);
    // Папку перенесли или отключили диск: путь остаётся, а не подменяется другой памятью, и причина сказана
    for (const gone of [chosen, path.join(root(dir), "нет", "memory")]) {
      const [at, from, problem] = pick(repo, { memoryDir: gone });
      assert.deepEqual([at, from], [gone, "settings"]);
      assert.match(String(problem), /нет на месте.*Новую на её месте ядро не заводит/);
    }
    assert.deepEqual(pick(repo, {}), [path.join(repo, "agent"), "repo", null]);
    assert.deepEqual(pick(repo), [path.join(repo, "agent"), "repo", null]);
    assert.deepEqual(pick(empty), [path.join(home, "jarvis-memory"), "default", null]);
    assert.ok(!fs.existsSync(path.join(home, "jarvis-memory")) && !fs.existsSync(chosen), "выбор папок не заводит");
    fs.mkdirSync(chosen);
    assert.deepEqual(pick(repo, { memoryDir: chosen }), [chosen, "settings", null]);
  });
  ok("память: негодная папка из настроек и нечитаемые настройки — следующий вариант и слова владельцу; негодная переменная — отказ, а не чужая память", () => {
    const bad = pick(repo, { memoryDir: path.join(paths.data, "memory") });
    assert.deepEqual(bad.slice(0, 2), [path.join(repo, "agent"), "repo"]);
    assert.match(String(bad[2]), /не годится: это данные Jarvis.*Сейчас память — /);
    assert.match(String(pick(repo, { memoryDir: dir("own"), projectDirs: [dir("own", "shop")] })[2]), /внутри неё папка проектов/);
    assert.match(String(pick(empty, '{"memoryDir":')[2]), /настройках, но они не прочитаны: settings\.json повреждён/);
    assert.match(said(() => pick(repo, {}, paths.home)), /^JARVIS_MEMORY \(.*папкой памяти быть не может/);
  });
  ok("закрытые места: данные, настройки программ, система, корень диска и всё, что их содержит; соседние папки годятся", () => {
    for (const d of [paths.data, path.join(paths.data, "attachments"), paths.claudeDir, path.join(paths.home, ".codex", "x"), path.dirname(paths.copies), paths.home, path.dirname(paths.home), path.parse(paths.home).root, process.env.SystemRoot!, path.join(process.env.ProgramFiles!, "App")])
      assert.ok(closedFolder(d), d);
    for (const d of [root(dir), path.join(paths.home, "jarvis-memory"), path.join(paths.home, "Documents"), paths.code]) assert.equal(closedFolder(d), null, d);
    for (const d of [paths.code, path.dirname(paths.code), path.join(paths.code, "app", "core"), path.join(paths.code, "docs"), path.join(paths.code, "docs", "boundaries"), "memory", "\\memory"]) assert.ok(memoryProblem(d, []), d);
    for (const d of [path.join(paths.code, "agent"), chosen]) assert.equal(memoryProblem(d, [paths.documents]), null, d);
  });
}
const root = (dir: (...p: string[]) => string) => path.dirname(dir("home"));

function lists(dir: (...p: string[]) => string) {
  const work = dir("Work"), one = dir("One"), inWork = dir("Work", "Shop"), gone = path.join(work, "..", "Gone");
  fs.writeFileSync(path.join(work, "note.txt"), "");
  // Заметки со своим index.md: ядро собирало бы индекс проектов поверх. Заголовок может и совпасть
  const notes = dir("Notes"), titled = dir("Titled"), ours = dir("Ours");
  fs.writeFileSync(path.join(notes, "index.md"), "# Мои заметки\n");
  fs.writeFileSync(path.join(titled, "INDEX.md"), "# Индекс проектов\n\nМой список, веду руками.\n");
  seedMemory(ours);
  const plan = (patch: FoldersPatch, was = {}) => planFolders(was, patch);
  ok("правка папок: новые папки проверены и записаны полным путём, null возвращает умолчание, пропавшая прежняя папка не мешает", () => {
    assert.deepEqual(plan({ projectRoots: [` ${work}\\ `], projectDirs: [one] }), { memoryDir: undefined, projectRoots: [work], projectDirs: [one] });
    assert.deepEqual(plan({ projectRoots: null, memoryDir: null }, { projectRoots: [work], projectDirs: [one], memoryDir: "C:\\x" }), { memoryDir: undefined, projectRoots: undefined, projectDirs: [one] });
    assert.deepEqual(plan({ projectRoots: [gone, work] }, { projectRoots: [gone] }).projectRoots, [gone, work]);
    assert.deepEqual(plan({ projectRoots: [] }).projectRoots, []);
    const mem = path.join(one, "memory");
    assert.equal(plan({ memoryDir: mem }, { projectRoots: [work] }).memoryDir, mem);
    assert.deepEqual([plan({ memoryDir: ours }).memoryDir, foreignIndex(ours), fs.existsSync(path.join(ours, "INDEX.md"))], [ours, false, true], "прежняя память Джарвиса: индекс в ней — ядра");
  });
  ok("правка папок: чего нет, файл, корень диска, система, данные Jarvis, сам Jarvis, память, повтор и неполный путь — отказ словами", () => {
    const refused: [FoldersPatch, RegExp][] = [
      [{ projectRoots: [gone] }, /папки нет/],
      [{ projectRoots: [path.join(work, "note.txt")] }, /это файл/],
      [{ projectRoots: [path.parse(work).root] }, /корень диска/],
      [{ projectRoots: [process.env.SystemRoot!] }, /системная папка/],
      [{ projectDirs: [path.join(paths.data, "drafts")] }, /данные Jarvis/],
      [{ projectRoots: [paths.home] }, /внутри неё /],
      [{ projectDirs: [path.join(paths.claudeDir, "projects")] }, /настройки Claude Code/],
      [{ projectDirs: [paths.code] }, /папка самого Jarvis/],
      [{ projectDirs: [path.join(paths.code, "app")] }, /папка самого Jarvis/],
      [{ projectRoots: [work, work.toUpperCase()] }, /названа дважды/],
      [{ projectRoots: [work], projectDirs: [work] }, /названа дважды/],
      [{ projectRoots: [work], projectDirs: [inWork] }, /уже среди проектов/],
      [{ projectRoots: ["Work"] }, /полный путь/],
      [{ projectRoots: ["\\Work"] }, /полный путь/],
      [{ projectRoots: "C:\\Work" as never }, /ожидался список/],
      [{ projectDirs: [42] as never }, /ожидался список/],
      [{ memoryDir: paths.home }, /внутри неё /],
      [{ memoryDir: path.join(paths.code, "app", "memory") }, /код Jarvis/],
      [{ memoryDir: work, projectDirs: [inWork] }, /внутри неё папка проектов|это память Джарвиса/],
      [{ memoryDir: path.join(gone, "memory") }, /нет/],
      [{ memoryDir: notes }, /уже есть свой INDEX\.md/],
      [{ memoryDir: titled }, /уже есть свой INDEX\.md/],
      [{ memoryDir: "memory" }, /полный путь/],
      [{ memoryDir: 7 as never }, /полный путь/],
    ];
    for (const [patch, why] of refused) assert.match(said(() => plan(patch)), why, JSON.stringify(patch));
    // Выбранная память ещё не действует (нужен перезапуск), но проектом стать уже не может
    assert.match(said(() => plan({ projectDirs: [dir("One", "memory", "x")] }, { memoryDir: path.join(one, "memory") })), /это память Джарвиса/);
  });
}

/** Проекты из нескольких мест: id тёзок, самая глубокая папка, обход с пропавшей папкой, прежние записи о рабочих копиях. */
async function namesakes(dir: (...p: string[]) => string) {
  const a = dir("A"), b = dir("B"), solo = dir("Solo", "Shop"), gone = path.join(root(dir), "Gone");
  for (const p of [[a, "Shop"], [b, "Shop"], [b, "Blog"], [b, ".hidden"], [b, "node_modules"]]) fs.mkdirSync(path.join(p[0]!, p[1]!));
  setPlaces({ projectRoots: [a, gone, b], projectDirs: [solo] });
  const ids = [path.join(a, "Shop"), path.join(b, "Shop"), path.join(b, "Blog"), solo].map(projectId);
  ok("id проекта: у первой папки проектов — имя, тёзка из другой — имя с хешем пути, без тёзки — просто имя; id не зависит от регистра", () => {
    assert.deepEqual([ids[0], ids[2]], ["doc:shop", "doc:blog"]);
    for (const id of [ids[1]!, ids[3]!]) assert.match(id, /^doc:shop~[0-9a-f]{6}$/);
    assert.equal(new Set(ids).size, 4);
    assert.equal(projectIdFor(path.join(b, "SHOP", "src").toUpperCase()), ids[1]);
    assert.equal(projectIdFor(path.join(solo, "src")), ids[3]);
    assert.ok(projectIdFor(b) === "group:temp" && projectIdFor(path.join(gone, "Old")) === "doc:old");
  });
  const scan = await scanFolders();
  ok("обход: недоступная папка — строка с причиной, остальные показаны; скрытые и служебные папки не проекты; сам Jarvis в списке всегда", () => {
    assert.deepEqual(scan.dirs.map((d) => path.relative(root(dir), d)).filter((d) => !d.startsWith("..") && !path.isAbsolute(d)).sort(), ["A\\Shop", "B\\Blog", "B\\Shop", "Solo\\Shop"]);
    assert.ok(scan.dirs.includes(paths.code));
    assert.deepEqual(foldersView(scan, "память не заведена"), {
      code: paths.code, memory: paths.memory, memoryFrom, memoryProblem: "память не заведена",
      roots: [{ path: a, ok: true, note: "проектов: 1" }, { path: gone, ok: false, note: "папки нет: диск отключён или её перенесли" }, { path: b, ok: true, note: "проектов: 2" }],
      dirs: [{ path: solo, ok: true, note: null }],
    });
  });
  ok("снимок: папка памяти пропала после сохранения — причина словами с её путём, и у той, что ещё ждёт перезапуска; на месте или задана переменной — молчит", () => {
    const said = (chosen?: string, from: typeof memoryFrom = "settings") => foldersView(scan, null, chosen, from).memoryProblem ?? "";
    const here = fs.existsSync(paths.memory);
    if (here) assert.deepEqual([said(), said(a)], ["", ""]);
    assert.ok(said(gone).includes(here ? gone : paths.memory));
    assert.match(said(gone), /нет на месте.*Верни папку или выбери/);
    // Переменная сильнее настройки: старый выбор в работу не вернётся и после перезапуска, пропал он или нет
    assert.equal(said(gone, "env"), said(a, "env"));
  });
  const list = await buildProjects([], {}, {}, { pagesDir: path.join(root(dir), "нет") });
  ok("проекты: тёзки различаются именем и страницей, у остальных имя — имя папки", () => {
    assert.deepEqual(list.filter((p) => p.path !== paths.code).map((p) => p.name).sort(), ["Blog", "Shop", "Shop (B)", "Shop (Solo)"]);
  });
  const file = path.join(root(dir), "worktrees.json");
  fs.writeFileSync(file, JSON.stringify({ "нет-такой-копии": "jarvis" }));
  ok("рабочие копии: прежняя запись именами читается как папки «Документов»; копия, из которой идёт ядро, — сам Jarvis", () => {
    assert.equal(new Worktrees(file).mainOf(path.join(paths.documents, "Нет-такой-копии")), path.join(paths.documents, "jarvis").toLowerCase());
    assert.equal(new Worktrees(file).mainOf(paths.code), null);
  });
}

/** Папка проектов на съёмном диске: пока его нет, страницы и имена ждут; удалённый проект — по-прежнему в архив. */
async function awayDisk(dir: (...p: string[]) => string) {
  const disk = dir("Disk"), work = dir("Disk", "Work"), shop = dir("Disk", "Work", "Lamp"), solo = dir("Disk", "Bell"), here = dir("Here");
  const agent = dir("agent-pages"), pagesDir = path.join(agent, "projects"), off = path.join(root(dir), "Off");
  setPlaces({ projectRoots: [work, here], projectDirs: [solo] });
  for (const d of [shop, solo]) fs.writeFileSync(path.join(d, "PROJECT.md"), "> Сейчас: в работе\n");
  const missing = new Map<string, number>(), t0 = Date.now();
  const build = async (hours: number) => buildPages(await buildProjects([], {}, {}, { pagesDir }), new Map(), { agent, now: t0 + hours * 3600e3, missing });
  const noted = (n: string) => fs.existsSync(path.join(pagesDir, `${n}.md`)) && fs.readFileSync(path.join(pagesDir, `${n}.md`), "utf8").includes("[решение] заметка");
  await build(0);
  for (const n of ["lamp", "bell"]) fs.appendFileSync(path.join(pagesDir, `${n}.md`), "\n[решение] заметка\n");
  fs.renameSync(disk, off);
  // Тёзка, появившийся, пока диска нет, чужую страницу с заметками не получает
  fs.writeFileSync(path.join(dir("Here", "Lamp"), "PROJECT.md"), "> Сейчас: другой\n");
  await build(1);
  await build(60);
  const away = [noted("lamp"), noted("bell"), fs.existsSync(path.join(pagesDir, "lamp-2.md")), noted("lamp-2")];
  fs.renameSync(off, disk);
  await build(61);
  const back = [noted("lamp"), noted("bell")];
  fs.renameSync(disk, off);
  await build(62);
  fs.renameSync(off, disk);
  fs.rmSync(shop, { recursive: true });
  // Место вернулось без проекта: сутки идут с этой минуты, а не с отключения диска
  await build(90);
  const wait = noted("lamp");
  await build(115);
  ok("страницы: пока папка проектов недоступна, их заметки ждут на месте сколько угодно и тёзке не достаются; вернулась без проекта — через сутки страница в архиве", () => {
    assert.deepEqual([away, back], [[true, true, true, false], [true, true]]);
    assert.deepEqual([wait, noted("lamp"), noted("bell")], [true, false, true]);
    assert.ok(fs.readFileSync(path.join(agent, "archive", "pages", "lamp.md"), "utf8").includes("[решение] заметка"));
  });
}

async function settings(dir: (...p: string[]) => string) {
  const file = path.join(dir("data"), "settings.json"), work = dir("Work");
  const live = structuredClone(DEFAULT_SETTINGS);
  const plan = (b: FoldersPatch) => planSettings(live, b, {} as PatchHost, { has: () => true, hasEffort: () => true, canDraft: () => true }, new Map());
  const roots = plan({ projectRoots: [work] });
  storeSettings(live, roots.next, (s) => saveSettings(s, file));
  const kept = loadSettings({ file }).projectRoots;
  const memory = plan({ memoryDir: path.join(work, "..", "mem") });
  storeSettings(live, plan({ projectRoots: null }).next, (s) => saveSettings(s, file));
  ok("настройки: список папок пересобирает проекты сразу, память ждёт перезапуска, сброс убирает поле с диска; отказ ничего не меняет", () => {
    assert.deepEqual([kept, roots.effects.folders, memory.effects.folders], [[work], true, undefined]);
    assert.ok(!("projectRoots" in JSON.parse(fs.readFileSync(file, "utf8"))) && live.projectRoots === undefined);
    assert.match(said(() => plan({ projectRoots: [paths.data] })), /добавить нельзя/);
  });
  const mem = path.join(work, "..", "mem2"), inFile = path.join(work, "note.txt", "mem");
  fs.writeFileSync(path.dirname(inFile), "");
  const commit = (b: FoldersPatch) => commitPatch(live, b, {} as PatchHost, { has: () => true, hasEffort: () => true, canDraft: () => true }, (s) => saveSettings(s, file)).then(() => "принято", (e: Error) => e.message);
  const planned = [plan({ memoryDir: mem }).next.memoryDir, fs.existsSync(mem)];
  const refused = [await commit({ memoryDir: inFile }), live.memoryDir];
  const taken = [await commit({ memoryDir: mem }), live.memoryDir, fs.existsSync(mem)];
  fs.rmdirSync(mem);
  const other = [await commit({ projectRoots: [work] }), fs.existsSync(mem)];
  ok("настройки: папку памяти заводит запись выбора, а не его проверка; не создалась — отказ и прежние настройки; пропавшую позже папку правка других полей не заводит", () => {
    assert.deepEqual([planned, taken, other], [[mem, false], ["принято", mem, true], ["принято", false]]);
    assert.match(String(refused[0]), /note\.txt.* не создана \(\w+\): настройки прежние/);
    assert.equal(refused[1], undefined);
  });
}

async function selfConfig() {
  const { sessions, q } = multiSdk();
  const patches: unknown[] = [];
  const c = new Control({
    emit: () => undefined, projects: () => [], liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => fakeSettings(), applySettings: async (p) => (patches.push(p), fakeSettings()) as never, query: q, persist: false, reportGapMs: 0,
  });
  c.sendJarvis("Привет");
  await tick();
  await jarvisTools(sessions[0]!).self_config.handler({ autoChainLimit: 1, memoryDir: "C:\\m", projectRoots: ["C:\\p"], projectDirs: [], updateCheck: false } as never, {});
  ok("self_config: папки памяти и проектов и проверку обновлений Джарвис не меняет — таких полей в правке настроек нет", () => assert.deepEqual(patches, [{ autoChainLimit: 1 }]));
  for (const r of c.runs.values()) r.stop();
}

/** Процесс без раскладки: порядок выбора, списки и настройки. */
const LISTS = "списки";
/** Память внутри кода: заготовка есть в любой копии репозитория, а agent/ владельца — нет (публичная версия). */
const INSIDE = path.join(paths.code, "templates", "agent");
/** Раскладки: где память, что в папках проектов, где папка данных. settings кладётся в подменённую папку данных. */
const LAYOUTS: Record<string, (home: string) => { memory?: string; local: string; settings: object }> = {
  [LISTS]: (home) => ({ memory: INSIDE, local: path.join(home, "AppData", "Local"), settings: {} }),
  "память внутри кода": (home) => ({ memory: INSIDE, local: path.join(home, "AppData", "Local"), settings: { projectRoots: [path.dirname(paths.code)] } }),
  "память отдельно": (home) => ({ local: path.join(home, "AppData", "Local"), settings: { memoryDir: path.join(home, "jarvis-memory"), projectRoots: [path.dirname(paths.code)] } }),
  "код вне папок проектов": (home) => ({ local: path.join(home, "ldata"), settings: { memoryDir: path.join(home, "jarvis-memory") } }),
};

function layout(name: string, home: string) {
  const l = LAYOUTS[name]!(home);
  fs.mkdirSync(path.join(l.local, "Jarvis"), { recursive: true });
  fs.writeFileSync(path.join(l.local, "Jarvis", "settings.json"), JSON.stringify(l.settings));
  // Чужой проект с тем же именем папки, что у репозитория Jarvis: имя защиты не даёт и не снимает
  fs.mkdirSync(path.join(home, "Documents", path.basename(paths.code), "app", "core"), { recursive: true });
  fs.mkdirSync(path.join(home, "jarvis-memory"));
  // Пустая переменная — «не задана»: core/checks/env.ts её не трогает, и папку выбирают настройки
  const env = { ...process.env, USERPROFILE: home, HOME: home, APPDATA: path.join(home, "AppData", "Roaming"), LOCALAPPDATA: l.local, OneDrive: undefined, JARVIS_MEMORY: l.memory ?? "", [LAYOUT]: name };
  const r = spawnSync(process.execPath, [path.join(CORE_DIR, "check.ts"), "folders"], { env, encoding: "utf8", windowsHide: true, timeout: 120e3 });
  // Ссылка на репозиторий снимается первой: общая уборка временной папки не должна даже подойти к настоящему коду
  for (const l of [path.join(home, "link"), path.join(home, "jarvis-memory", "out")]) if (fs.lstatSync(l, { throwIfNoEntry: false })) fs.unlinkSync(l);
  if (r.status !== 0) throw new Error(`${name}:\n${r.stdout}\n${r.stderr}`);
  for (const line of r.stdout.split(/\r?\n/)) if (line.startsWith("  ✓ ")) ok(line.slice(4), () => undefined);
}

/** Все правила, которые считаются от места кода, памяти или данных, — каждое в обе стороны. */
async function guards(name: string) {
  const say = (what: string, fn: () => void) => ok(`раскладка «${name}»: ${what}`, fn);
  setPlaces(loadSettings());
  const inside = name === "память внутри кода", outside = name === "код вне папок проектов";
  const { code, memory, data, home } = paths;
  const stranger = path.join(home, "Documents", path.basename(code));
  const self = projectIdFor(code), strangerId = projectIdFor(stranger);
  say("подмена на месте, память — где задано", () => {
    assert.ok(home.includes("jarvis-folders-") && data.startsWith(home));
    assert.deepEqual([memory, memoryFrom], inside ? [INSIDE, "env"] : [path.join(home, "jarvis-memory"), "settings"]);
  });

  if (memoryFrom === "settings") {
    // Папку перенесли: ни старт, ни сборщик страниц, ни инструменты ведущего не заводят на её месте новую пустую память
    fs.renameSync(memory, `${memory}-moved`);
    const seeded = seedMemory(), built = buildPages([], new Map());
    const append = await memoryTool.run({ op: "append", page: "x.md", text: "y" } as never, { host: { d: { agentDir: memory } } } as never);
    const idea = appendEvolutionIdea("Проба", "Идея без папки", "ui");
    const made = fs.existsSync(memory);
    fs.renameSync(`${memory}-moved`, memory);
    say("перенесённую папку памяти ядро молча новой не подменяет", () => {
      assert.deepEqual([seeded, made, idea], [[], false, "failed"]);
      assert.match(built, /нет на месте/);
      assert.match(JSON.stringify(append), /нет на месте/);
    });
  }

  const link = path.join(home, "link");
  fs.symlinkSync(code, link, "junction");
  const edit = (file: string, access: PolicyFacts["access"] = "normal") => {
    const facts: PolicyFacts = { kind: "jarvis", role: null, mode: "default", cwd: memory, access, planAuto: false, runGrants: false, ownerServer: false, grants: [], browser: () => ({ kind: "free" }) };
    const v = decide({ name: "Edit", input: { file_path: file, old_string: "a", new_string: "b" } }, facts);
    return v.do === "card" ? v.rule : v.do === "answer" ? v.result.behavior : v.do;
  };
  const CODE = ["app/core/main.ts", "docs/boundaries/security.md", "CLAUDE.md"];
  say("код Jarvis ведущий правит карточкой, на Турбо — отказ, и по ссылке тоже; тёзка и остальной репозиторий — обычная правка", () => {
    for (const f of CODE) {
      for (const base of [code, code.toUpperCase(), link]) assert.deepEqual([edit(path.join(base, f)), edit(path.join(base, f), "turbo")], [CARD_RULE.jarvisCode, "deny"], path.join(base, f));
      assert.deepEqual([edit(path.join(stranger, f)), edit(path.join(stranger, f), "turbo")], [CARD_RULE.jarvisEdit, "allow"], f);
    }
    assert.equal(edit(path.join(code, "README.md")), CARD_RULE.jarvisEdit);
  });
  say("в память ведущий пишет сам, рядом с ней — карточка; у программы без сверки свежести прямая запись в память закрыта", () => {
    assert.equal(edit(path.join(memory, "projects", "x.md")), "allow");
    for (const f of [`${memory}2`, stranger, path.join(code, "agent")]) assert.equal(edit(path.join(f, "TASKS.md")), CARD_RULE.jarvisEdit, f);
    if (!inside) {
      fs.symlinkSync(stranger, path.join(memory, "out"), "junction");
      assert.equal(edit(path.join(memory, "out", "x.md")), CARD_RULE.jarvisEdit, "ссылка из памяти наружу");
    }
    const write = (f: string) => jarvisPolicy("Write", { file_path: f }, { memoryTool: true });
    assert.deepEqual([write(path.join(memory, "TASKS.md"))?.behavior, write(path.join(stranger, "TASKS.md"))], ["deny", null]);
  });
  say("папка данных закрыта и ведущему, и в тексте команды — где бы ни лежала; путь к коду под это правило не попадает", () => {
    const file = path.join(data, "settings.json"), slash = file.replace(/\\/g, "/");
    assert.deepEqual([edit(file), edit(file, "turbo"), isVaultPath(file), isVaultPath(path.join(code, "app", "settings.json"))], ["deny", "deny", true, false]);
    for (const p of [file, slash, file.replace(/\\/g, "\\\\"), slash.replace(/^([A-Z]):/i, (_, d: string) => `/${d.toLowerCase()}`)]) assert.equal(coreOnly(`cat "${p}"`), DATA_RULE, p);
    for (const p of [path.join(code, "CLAUDE.md"), path.join(memory, "TASKS.md"), path.join(path.dirname(data), "Other", "x.json"), `${data}2\\x.json`]) assert.equal(coreOnly(`cat "${p}"`), null, p);
    assert.deepEqual([vaultFileTarget({ pattern: `${data.replace(/\\/g, "/")}/**` }), vaultFileTarget({ pattern: `${code.replace(/\\/g, "/")}/**` })], [true, false]);
    assert.deepEqual([dataUse(`cat '${slash}'`, "bash"), dataUse(`rm '${slash}'`, "bash")], ["read", "other"]);
  });
  say("стенд: без карточки — только со своими данными и своей памятью во временной папке; без памяти — правило ядра на любом уровне", () => {
    const run = (command: string) => (["normal", "auto", "turbo"] as const).map((access) => {
      const v = decide({ name: "Bash", input: { command } }, { kind: "worker", role: "work", mode: "default", cwd: code, access, planAuto: false, runGrants: false, ownerServer: false, grants: [], browser: () => ({ kind: "free" }) });
      return v.do === "answer" ? v.result.behavior : v.do;
    });
    const at = (mem: string) => `LOCALAPPDATA="$TEMP/jarvis-stand" ${mem} JARVIS_PORT=4795 npm start`;
    assert.deepEqual(run(at('JARVIS_MEMORY="$TEMP/jarvis-stand/memory"')), ["allow", "allow", "allow"]);
    // домашняя папка здесь сама лежит во временной, поэтому чужая память — от корня диска
    for (const mem of ["", `JARVIS_MEMORY="${path.parse(code).root.replace(/\\/g, "/")}jarvis-memory"`]) assert.deepEqual(run(at(mem)), ["card", "card", "deny"], mem);
  });
  const listed = (await scanFolders()).dirs; // отсюда берут проект выдача ключа и черновик
  say("папка проекта: сам Jarvis — да, папка данных, память и посторонняя папка — нет", () => {
    assert.deepEqual([code, data, memory, path.join(home, "elsewhere")].map((d) => listed.includes(d)), [true, false, false, false]);
    assert.equal(projectDirProblem(code, "Jarvis"), null);
    assert.equal(projectDirProblem(stranger, "Тёзка") === null, outside);
    for (const d of [data, path.join(code, "app"), path.join(home, "elsewhere"), ...(inside ? [] : [memory])]) assert.ok(projectDirProblem(d, "x"), d);
  });
  say("сам Jarvis узнаётся по папке, а не по имени: сессии в коде и в памяти — его, тёзка — другой проект", () => {
    assert.deepEqual([code, link, stranger, memory].map(isSelf), [true, true, false, false]);
    assert.deepEqual([projectDirAt(path.join(memory, "projects")), projectIdFor(path.join(code, "app"))], [code, self]);
    assert.notEqual(self, strangerId);
    assert.equal(strangerId.startsWith("doc:"), outside);
  });

  const { sessions, q } = multiSdk();
  const projs = [{ id: strangerId, name: "Jarvis", path: stranger, kind: "documents", status: "active" }, { id: self, name: "Jarvis (свой)", path: code, kind: "documents", status: "active" }];
  const agentDir = path.join(home, "ideas");
  fs.mkdirSync(agentDir);
  // Другая рабочая копия того же репозитория: так выглядит основная папка, когда ядро идёт из рабочей копии, и наоборот
  const copy = path.join(home, "copy"), alien = path.join(home, "alien");
  for (const [dir, main] of [[copy, worktreeMain(code) ?? code], [alien, stranger]] as const) {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, ".git"), `gitdir: ${main.replace(/\\/g, "/")}/.git/worktrees/x\n`);
  }
  const REPO = [code, link, path.join(code, "app"), copy], OTHER = [stranger, alien, home, data];
  for (const [i, dir] of [...REPO, ...OTHER].entries()) projs.push({ id: `doc:p${i}`, name: `p${i}`, path: dir, kind: "documents", status: "active" });
  const c = new Control({
    emit: () => undefined, projects: () => projs as never, liveState: () => ({}), searchSessions: () => "", buildPages: async () => "", onRateLimit: () => undefined,
    settings: () => fakeSettings(), query: q, persist: false, reportGapMs: 0, agentDir,
    drafts: {} as never, consultants: { toolNote: () => "", draftNote: () => "", draft: () => ({ refused: { result: { ok: false, code: "off", error: "дошло до консультанта" } } }) } as never,
  });
  await c.models();
  c.sendJarvis("Привет");
  await tick();
  const lead = sessions.find((x) => x.options.mcpServers?.jarvis)!; // первым процессом идёт список моделей
  const init = (cwd: string) => {
    const i = (c as any).workerInit({ title: "t", projectId: projectIdFor(cwd), parentRunId: c.jarvis().id, role: "work", model: "claude-opus-5-6", self: () => c.jarvis(), cwd });
    const rules = i.options.systemPrompt.append as string;
    return [i.runGrants, rules.includes("Ты правишь код самого Jarvis"), rules.includes(path.join(memory, "EVOLUTION.md"))];
  };
  say("исполнитель в репозитории Jarvis, папке внутри него и другой его рабочей копии: без разрешений «до конца запуска» и с порядком правок; у тёзки и чужой копии — наоборот", () => {
    for (const d of REPO) assert.deepEqual([inJarvisRepo(d), init(d)], [true, [false, true, true]], d);
    for (const d of OTHER) assert.deepEqual([inJarvisRepo(d), init(d)], [false, [true, false, false]], d);
  });
  const drafts = [...REPO, ...OTHER].map((_, i) => c.draftDesk.draft(c.jarvis(), { consultant: "x", project: `p${i}`, task: "t" }, false).match(/черновиком не правится|дошло до консультанта/)?.[0]);
  say("черновик от консультанта: для кода Jarvis — отказ, проект-тёзка до консультанта доходит", () => {
    assert.deepEqual(drafts, [...REPO.map(() => "черновиком не правится"), ...OTHER.map(() => "дошло до консультанта")]);
  });
  say("ведущему не грузятся правила разработки ядра и десктопа — каждые от своей папки", () => {
    const at = (...p: string[]) => path.join(...p).replace(/\\/g, "/");
    assert.deepEqual(LEAD_MD_EXCLUDES, [at(code, "CLAUDE.md"), at(memory, ".claude", "rules", "desktop.md")]);
    assert.deepEqual([c.jarvis().cwd, c.jarvis().projectId], [memory, self]);
    const note = lead.options.systemPrompt.append as string;
    assert.ok(note.includes(memory) && note.includes(`dispatch_worker(project: "${self}"`), "заметка называет папку памяти и проект самого Jarvis");
  });
  await jarvisTools(lead).propose_self_upgrade.handler({ title: "Быстрые теги", idea: "Теги на главном экране", task: "Добавь быстрые теги на главный экран", scope: "ui" }, {});
  say("propose_self_upgrade предлагает запуск в папке самого Jarvis, а не у тёзки", () => {
    assert.deepEqual(c.jarvis().items.flatMap((x) => (x.k === "proposal" ? [x.projectId] : [])), [self]);
  });

  // Папка памяти пропала при живом ядре: диск отключили или папку перенесли
  const talk = c.jarvis();
  started(lead, "talk");
  reply(lead, spoke("Слушаю."));
  await endTurn(lead);
  talk.addItem({ k: "actions", id: "act", t: 1, items: [{ label: "Дальше", reply: "Дальше" }] });
  talk.addItem({ k: "survey", id: "sheet", t: 1, title: "Вид", questions: [], state: "open" } as never);
  const sends = [() => c.sendJarvis("Ты тут?"), () => c.answerSurvey("sheet", {}), () => c.ownerSend("jarvis", "Ты тут?"), () => c.sendRun(talk.id, "Ты тут?"), () => c.pickAction(talk.id, "act", 0)];
  const [items, morning] = [JSON.stringify(talk.items), c.morningWait()];
  fs.renameSync(agentDir, `${agentDir}-away`);
  const lost = [...sends.map(said), c.morningWait()];
  const untouched = JSON.stringify(talk.items) === items && talk.status === "idle";
  // Ход, который начало само ядро (отчёт, будильник), до отказа не доходит: программа не стартует, и слова даёт запуск
  Object.assign(talk, { cwd: agentDir });
  talk.sendSystem("Отчёт исполнителя");
  await tick();
  lead.push({ crash: "spawn node.exe ENOENT" });
  await tick();
  const fell = [talk.status, talk.error];
  fs.renameSync(`${agentDir}-away`, agentDir);
  const back = said(sends[0]!);
  await tick();
  const raised = c.jarvis();
  sessions.at(-1)!.push({ crash: "spawn node.exe ENOENT" });
  await tick();
  say("папки памяти нет: владельцу отказ с путём и что делать, разговор прежний, утренний обход ждёт её; ход самого ядра падает с теми же словами, а не «spawn ENOENT»", () => {
    assert.deepEqual(lost, [...sends.map(() => lostMemory(agentDir)), `ждёт папку памяти: ${agentDir} нет на месте`]);
    assert.ok(lostMemory(agentDir).includes(agentDir) && untouched);
    assert.deepEqual(fell, ["error", lostMemory(agentDir)]);
  });
  say("папка памяти вернулась: реплика уходит, обход не ждёт, а чужая ошибка программы остаётся своими словами", () => {
    assert.deepEqual([back, morning, c.morningWait()], ["принято", null, null]);
    assert.deepEqual([raised.id !== talk.id, raised.error], [true, "spawn node.exe ENOENT"]);
  });

  // Файл задач лежит в той же папке: разбор «От тебя» и правка списка читают его раньше, чем дело дойдёт до ведущего
  const file = path.join(agentDir, "TASKS.md");
  fs.writeFileSync(file, "## Жду\n\n- [ ] **Тариф** — выбрать\n- [ ] **Скидка** — назвать\n");
  const [tariff, sale] = tasks.list(file).map((t) => t.text) as [string, string];
  const closed = c.reviewTasks({ items: [{ text: sale, verdict: "done" }] });
  c.saveReview({ items: [{ text: tariff, note: "средний" }] });
  const words = { items: [{ text: tariff, note: "30 %" }] };
  const edits = [() => c.reviewTasks(words), () => c.reviewTasks({ items: [] }), () => c.saveReview(words), () => c.dropSaved({}), () => c.undoReview(closed.id!), () => tasks.add("Жду", "Новая", null, file), () => tasks.complete(tariff, file)];
  const refusal = (fn: () => unknown) => {
    try {
      fn();
      return "принято";
    } catch (e) {
      return [failCode(e), (e as Error).message];
    }
  };
  const before = [fs.readFileSync(file, "utf8"), JSON.stringify(tasks.readSaved(file))];
  fs.renameSync(agentDir, `${agentDir}-away`);
  const gone = edits.map(refusal);
  const made = fs.existsSync(agentDir);
  fs.renameSync(`${agentDir}-away`, agentDir);
  const after = [fs.readFileSync(file, "utf8"), JSON.stringify(tasks.readSaved(file))];
  const undone = c.undoReview(closed.id!).restored.length;
  const returned = c.dropSaved({}).items.map((i) => i.note);
  say("папки памяти нет: «Отправить», «Сохранить», возврат сохранённого, отмена и правка списка задач отказывают теми же словами с кодом 409, а не «ENOENT»; папка вернулась — слова владельца и отмена на месте", () => {
    assert.deepEqual(gone, edits.map(() => [409, lostMemory(agentDir)]));
    assert.deepEqual([made, after], [false, before]);
    assert.deepEqual([undone, returned], [1, ["средний"]]);
  });
  for (const r of c.runs.values()) r.stop();
}
