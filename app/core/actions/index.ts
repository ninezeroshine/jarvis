// Команды проекта, которые владелец запускает кнопкой: запустить, проверить, собрать и свои. Ядро держит процесс, вывод и
// список; дерево процессов ведёт core/resources.ts. Запуск — только по запросу панели и только той команды, текст которой
// владелец видел: инструмента для агентов здесь нет. Правила — docs/boundaries/actions.md.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { cliEnv } from "../env.ts";
import { fail } from "../errors.ts";
import { DamagedFile, keepBroken, readJson, writeAtomic } from "../files.ts";
import { gb } from "../machine.ts";
import { insideDir, placeKey } from "../paths.ts";
import { redact, secretIn } from "../redact.ts";
import type { Resources, StartInfo } from "../resources.ts";
import { OutputLog } from "./output.ts";
import { portsIn, takenPort } from "./ports.ts";
import { expand, missing, suggest, type Expansion, type Suggestion } from "./suggest.ts";

export interface ActionProject {
  id: string;
  name: string;
  path: string | null;
  kind: string;
}

/** Команда, которую владелец добавил или поправил; id предложенной — его правка вместо неё. */
interface OwnCommand {
  id: string;
  title: string;
  command: string;
  dir: string;
}
interface ProjectList {
  own: OwnCommand[];
  hidden: string[];
}

export interface CommandView {
  id: string;
  title: string;
  command: string;
  dir: string;
  /** own — добавил или поправил владелец, files — предложено по файлам проекта. */
  from: "own" | "files";
  /** Правка предложенной: её можно снять и вернуться к предложенной. */
  edited: boolean;
  expands: Expansion[];
  /** Отпечаток показанного: с ним панель просит запуск. */
  seen: string;
  /** Почему сейчас не запустится, словами. */
  problem: string | null;
  /** Из файлов проекта команда пропала, а запущенная ещё работает: остаётся только остановить её. */
  gone?: true;
}

/** Последний запуск команды. running — идёт; stopping — снимается; left — кончилась, но оставила работать программы; done — всё. */
export interface ActionRun {
  project: string;
  projectName: string;
  command: string;
  title: string;
  text: string;
  state: "running" | "stopping" | "left" | "done";
  startedAt: number;
  endedAt: number | null;
  code: number | null;
  /** Чем кончилась; restart — её снял перезапуск ядра, unknown — ядро упало, и снята ли она, неизвестно. */
  outcome: "ok" | "failed" | "stopped" | "restart" | "unknown" | null;
  /** Слова к исходу: не поднялась, снялась не вся. */
  note: string | null;
  urls: string[];
  left: string[];
  /** Память дерева, ГБ; null — ещё не замерена. */
  gb: number | null;
}

interface Live {
  view: ActionRun;
  runId: string;
  child: ChildProcess;
  log: OutputLog;
  /** Владелец нажал «Остановить»: код выхода снятого процесса — не провал. */
  stopped: boolean;
  /** Выход корня уже разобран. */
  out: boolean;
}

/** Последний запуск команды: что видит панель и что нужно ядру, в том числе после перезапуска. */
interface Last {
  view: ActionRun;
  live: Live | null;
  /** Запуск в учёте ресурсов: по нему следующая жизнь ядра узнаёт, снята ли команда. */
  runId: string | null;
  /** Порты, на которых команда отвечала: перед новым запуском видно, свободны ли они. */
  ports: number[];
  /** Исход, который станет верным, когда учёт подтвердит, что от прошлой жизни ничего не осталось. */
  settled?: ActionRun["outcome"];
}

/** Ответ на запуск: сейчас не время — причина, и владелец решает сам. */
export type StartAnswer = { ok: true } | { ok: false; why: string };

export interface ActionsDeps {
  resources: Pick<Resources, "reserve" | "spawned" | "save" | "remains" | "cut" | "usage" | "startShort" | "cpuShort" | "recover">;
  projects: () => readonly ActionProject[];
  memFloorGb: () => number;
  /** Список команд и последние исходы: в папке данных ядра, агентам она закрыта. */
  file: string;
  changed: (runs: ActionRun[]) => void;
  notice?: (n: { tone: "lime" | "coral"; title: string; detail: string; href: string }) => void;
  spawn?: (command: string, options: SpawnOptions) => ChildProcess;
  /** Первый занятый порт и кто его держит, словами; null — свободны. */
  taken?: (ports: number[]) => Promise<{ port: number; who: string | null } | null>;
  now?: () => number;
}

const TITLE_MAX = 40;
const COMMAND_MAX = 2000;
const OWN_MAX = 40;
/** Окно, чтобы дочитать вывод после выхода: внук может держать трубу открытой, и «close» не придёт. */
const DRAIN_MS = 400;
/** Короче этого команда кончается у владельца на глазах, объявление не нужно. */
const NOTICE_MS = 8000;
/** Столько ждёт остановка ядра, пока снимаются команды: остальное добьёт следующая его жизнь. */
const SHUTDOWN_MS = 12_000;

/** Папки программ. Ключей здесь нет: окружение — белый список (cliEnv), а не вычитание. */
const TOOL_ENV = ["PNPM_HOME", "BUN_INSTALL", "VOLTA_HOME", "NVM_HOME", "NVM_SYMLINK", "CARGO_HOME", "RUSTUP_HOME", "GOPATH", "GOROOT", "DOTNET_ROOT", "UV_CACHE_DIR", "CUDA_PATH", "PLAYWRIGHT_BROWSERS_PATH"];
export function actionEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env = cliEnv(src);
  for (const k of TOOL_ENV) if (src[k]) env[k] = src[k];
  // BROWSER=none: vite и CRA сами открыли бы вкладку, а ссылка и так стоит рядом с кнопкой
  return { ...env, NO_COLOR: "1", BROWSER: "none", PYTHONUNBUFFERED: "1", PYTHONUTF8: "1" };
}

const CRASHED = "Jarvis закрылся аварийно, пока команда шла. Её программы могли остаться работать.";

const key = (project: string, command: string) => `${project}\n${command}`;
const print = (command: string, dir: string, whole: string) => createHash("sha256").update(JSON.stringify([command, dir, whole])).digest("hex").slice(0, 32);
const oneLine = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\r\n\u0000]+/g, " ").trim().slice(0, max) : "");
const secs = (ms: number) => (ms < 60_000 ? `${Math.max(1, Math.round(ms / 1000))} с` : `${Math.floor(ms / 60_000)} мин ${Math.floor((ms % 60_000) / 1000)} с`);

export class Actions {
  private readonly d: ActionsDeps;
  private readonly now: () => number;
  private lists: Record<string, ProjectList> = {};
  /** Последний запуск каждой команды, ключ — проект и команда. Без Live — исход прошлой жизни ядра. */
  private readonly runs = new Map<string, Last>();
  /** Что не так с файлом списка, словами для владельца. */
  private problem: string | null = null;
  /** Файл не прочитался: писать поверх него нельзя. */
  private readOnly = false;
  private closing = false;

  constructor(d: ActionsDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    this.load();
  }

  // ---------- список ----------

  private project(id: string): { p: ActionProject; root: string } {
    const p = this.d.projects().find((x) => x.id === id);
    if (!p) throw fail("Проект не найден", 404);
    if (p.kind !== "documents" || !p.path) throw fail("Команды есть только у папок проектов: добавь папку в настройках, раздел «Папки».", 409);
    if (!fs.existsSync(p.path)) throw fail(`Папки ${p.path} нет на месте: её перенесли или отключили диск.`, 409);
    return { p, root: p.path };
  }

  private listOf(id: string): ProjectList {
    return this.lists[id] ?? { own: [], hidden: [] };
  }

  /** Команды проекта: свои на месте предложенных с тем же id, затем добавленные. raw — без маскировки, для запуска. */
  private commands(id: string, root: string): { list: { raw: OwnCommand; view: CommandView }[]; more: Suggestion[]; hidden: number } {
    const { own, hidden } = this.listOf(id);
    const { main, more } = suggest(root);
    const offered = new Set(main.map((s) => s.id));
    const mine = new Map(own.map((c) => [c.id, c]));
    const item = (c: OwnCommand, from: CommandView["from"]) => {
      const dir = path.join(root, c.dir);
      const bad = this.dirProblem(root, c.dir);
      const { shown, whole } = bad ? { shown: [], whole: "" } : expand(c.command, dir);
      const view: CommandView = {
        id: c.id, title: c.title, command: redact(c.command), dir: c.dir, from, edited: from === "own" && offered.has(c.id),
        expands: shown.map((e) => ({ name: e.name, text: redact(e.text) })), seen: print(c.command, c.dir, whole),
        problem: bad ?? missing(c.command, dir, root),
      };
      return { raw: c, view };
    };
    const list = [
      ...main.filter((s) => mine.has(s.id) || !hidden.includes(s.id)).map((s) => (mine.has(s.id) ? item(mine.get(s.id)!, "own") : item(s, "files"))),
      ...own.filter((c) => !offered.has(c.id)).map((c) => item(c, "own")),
    ];
    // Сценарий убрали из файлов, а команда ещё работает: без строки её нечем было бы остановить
    for (const { view: r } of this.runs.values())
      if (r.project === id && r.state !== "done" && !list.some((c) => c.raw.id === r.command))
        list.push({
          raw: { id: r.command, title: r.title, command: r.text, dir: "" },
          view: { id: r.command, title: r.title, command: r.text, dir: "", from: "files", edited: false, expands: [], seen: "", problem: "В файлах проекта этой команды больше нет. Она работает, пока ты её не остановишь.", gone: true },
        });
    return { list, more, hidden: hidden.filter((h) => offered.has(h) && !mine.has(h)).length };
  }

  private dirProblem(root: string, dir: string): string | null {
    const abs = path.resolve(root, dir);
    if (!insideDir(abs, root)) return "Папка команды вне проекта.";
    if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) return `Папки «${dir}» в проекте нет.`;
    return insideDir(placeKey(abs), placeKey(root)) ? null : "Папка команды — ссылка наружу проекта.";
  }

  view(id: string) {
    const { root } = this.project(id);
    const { list, more, hidden } = this.commands(id, root);
    return { root, commands: list.map((c) => c.view), more: more.map((s) => ({ title: s.title, command: s.command, dir: s.dir })), hidden, problem: this.problem };
  }

  private find(id: string, root: string, command: unknown) {
    const c = this.commands(id, root).list.find((x) => x.raw.id === command);
    if (!c) throw fail("Такой команды уже нет: обнови страницу.", 404);
    return c;
  }

  /** Добавить свою или поправить любую. У предложенной правка ложится поверх, и к ней можно вернуться. */
  save(id: string, b: { id?: unknown; title?: unknown; command?: unknown; dir?: unknown }) {
    const { root } = this.project(id);
    const title = oneLine(b.title, TITLE_MAX);
    const command = oneLine(b.command, COMMAND_MAX);
    if (!title) throw fail("Назови команду: это подпись на кнопке.");
    if (!command) throw fail("Напиши саму команду.");
    const dir = oneLine(b.dir, 300).replace(/\\/g, "/").replace(/^\.\/+|\/+$/g, "").replace(/^\.$/, "");
    const bad = this.dirProblem(root, dir);
    if (bad) throw fail(bad);
    const list = this.listOf(id);
    const was = typeof b.id === "string" && b.id ? this.find(id, root, b.id) : null;
    if (!was && list.own.length >= OWN_MAX) throw fail(`Своих команд уже ${OWN_MAX}: убери лишние.`);
    // Панель видела команду с замаскированным ключом: не тронута — в файле остаётся настоящая, а не звёздочки
    const text = was && command === was.view.command ? was.raw.command : command;
    if (secretIn(text) || secretIn(title)) throw fail("В команде лежит сам ключ: она хранится открытым текстом, поэтому не сохранена. Положи ключ в .env проекта — раздел «Ключи» впишет его туда сам — и убери из команды: программа прочитает его из файла.");
    const next: OwnCommand = { id: was?.raw.id ?? `own:${randomUUID().slice(0, 8)}`, title, command: text, dir };
    const own = list.own.some((c) => c.id === next.id) ? list.own.map((c) => (c.id === next.id ? next : c)) : [...list.own, next];
    this.store(id, { own, hidden: list.hidden.filter((h) => h !== next.id) });
    return this.view(id);
  }

  /** Убрать: своя удаляется, правка предложенной снимается, предложенная прячется. */
  remove(id: string, command: unknown) {
    const { root } = this.project(id);
    const { view: c } = this.find(id, root, command);
    if (this.active(id, c.id)) throw fail("Команда работает: сначала останови её.", 409);
    const list = this.listOf(id);
    this.store(id, c.from === "own" ? { ...list, own: list.own.filter((o) => o.id !== c.id) } : { ...list, hidden: [...new Set([...list.hidden, c.id])] });
    if (!c.edited && this.runs.delete(key(id, c.id))) this.tell();
    return this.view(id);
  }

  /** Вернуть спрятанные предложенные. */
  restore(id: string) {
    this.project(id);
    this.store(id, { ...this.listOf(id), hidden: [] });
    return this.view(id);
  }

  // ---------- запуск ----------

  private active(id: string, command: string): boolean {
    const s = this.runs.get(key(id, command))?.view.state;
    return !!s && s !== "done";
  }

  /** Команда, которую можно запустить прямо сейчас; нельзя — отказ словами. */
  private ready(id: string, command: unknown, seen: unknown) {
    if (this.closing) throw fail("Jarvis перезапускается: запусти команду после.", 409);
    const { p, root } = this.project(id);
    const { raw, view: c } = this.find(id, root, command);
    if (c.gone) throw fail("Этой команды больше нет в файлах проекта.", 409);
    if (c.seen !== seen) throw fail("Команда изменилась с тех пор, как ты её видел: файлы проекта правили. Прочитай новый текст и нажми ещё раз.", 409);
    const at = key(id, c.id);
    const was = this.runs.get(at);
    if (was?.view.state === "left") throw fail(`Прошлый запуск оставил работать: ${was.view.left.join(", ")}. Сначала останови это.`, 409);
    if (this.active(id, c.id)) throw fail("Команда уже работает.", 409);
    const bad = this.dirProblem(root, c.dir);
    if (bad) throw fail(bad, 409);
    const info: StartInfo = { cwd: root, role: null, browser: false, command: true };
    return { p, root, raw, c, at, info, ports: [...new Set([...(was?.ports ?? []), ...portsIn([raw.command, ...c.expands.map((e) => e.text)].join("\n"))])] };
  }

  /**
   * Запустить команду, которую владелец видит на экране. seen — отпечаток показанного: агент мог поправить package.json между
   * показом и нажатием, и тогда исполнилось бы не то, что прочитано. force — владелец пустил, хотя машине тяжело или порт
   * команды занят.
   */
  async start(id: string, command: unknown, seen: unknown, force = false): Promise<StartAnswer> {
    const { info, ports } = this.ready(id, command, seen);
    if (!force) {
      const heavy = this.heavy(info);
      const taken = await (this.d.taken ?? takenPort)(ports);
      const busy = taken && `Порт ${taken.port} уже занят${taken.who ? `, его держит ${taken.who}` : ""}. Возможно, прошлый запуск ещё работает: тогда новый не откроется или займёт другой порт.`;
      if (heavy || busy) return { ok: false, why: [heavy && `${heavy} Компьютер может начать тормозить.`, busy].filter(Boolean).join(" ") };
    }
    // Пока порт проверялся, команду могли поправить или запустить из другого окна
    return this.launch(id, this.ready(id, command, seen));
  }

  private launch(id: string, { p, root, raw, c, at, info, ports }: ReturnType<Actions["ready"]>): StartAnswer {
    const runId = `cmd-${randomUUID().slice(0, 12)}`;
    const view: ActionRun = {
      project: id, projectName: p.name, command: c.id, title: c.title, text: c.command, state: "running",
      startedAt: this.now(), endedAt: null, code: null, outcome: null, note: null, urls: [], left: [], gb: null,
    };
    const run = this.d.spawn ?? ((cmd: string, o: SpawnOptions) => nodeSpawn(cmd, o));
    let child: ChildProcess;
    try {
      child = run(raw.command, { shell: true, cwd: path.join(root, c.dir), env: actionEnv(), windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    } catch (e) {
      throw fail(`Команда не запустилась: ${(e as Error).message}`, 409);
    }
    const live: Live = { view, runId, child, log: new OutputLog(), stopped: false, out: false };
    this.runs.set(at, { view, live, runId, ports });
    if (child.pid) {
      this.d.resources.reserve(runId, info);
      this.d.resources.spawned(runId, child.pid, { ...info, worker: false });
      // Сразу на диск: упавшее через секунду ядро добьёт процесс в следующей жизни
      this.d.resources.save();
    }
    child.stdout?.on("data", (b: Buffer) => this.took(live, "out", b));
    child.stderr?.on("data", (b: Buffer) => this.took(live, "err", b));
    child.once("error", (e) => {
      view.note = `Не запустилась: ${e.message}`;
      if (!child.pid) void this.ended(live, null);
    });
    child.once("exit", (code) => void this.ended(live, code));
    console.log(`[actions] ${p.name}: «${c.title}» запущена, процесс ${child.pid ?? "нет"}`);
    this.store();
    this.tell();
    return { ok: true };
  }

  /** Почему тяжёлому сейчас не время — теми же мерками, что у исполнителей; null — можно. */
  private heavy(info: StartInfo): string | null {
    const floor = this.d.memFloorGb();
    const mem = this.d.resources.startShort(floor);
    if (mem) return `Свободно ${gb(mem.free)} ГБ памяти из ${gb(mem.total)}, а запас для новых запусков — ${floor} ГБ${mem.reserved > 0 ? `, и ещё ${gb(mem.reserved)} ГБ обещано недавно начатым` : ""}.`;
    const cpu = this.d.resources.cpuShort(info);
    return cpu ? `Процессор загружен на ${cpu.pct} % уже ${cpu.min} мин.` : null;
  }

  private took(l: Live, from: "out" | "err", b: Buffer) {
    if (!l.log.push(from, b)) return;
    l.view.urls = [...l.log.urls];
    // Порт — сразу на диск: упади ядро, следующее узнает по нему, занят ли он
    const last = this.runs.get(key(l.view.project, l.view.command));
    if (last?.live === l) last.ports = portsIn(l.view.urls.join("\n"));
    this.store();
    this.tell();
  }

  private async ended(l: Live, code: number | null): Promise<void> {
    if (l.out) return;
    l.out = true;
    const { child, view } = l;
    const at = this.now();
    if (!child.stdout?.closed || !child.stderr?.closed)
      await new Promise<void>((done) => {
        const t = setTimeout(done, DRAIN_MS);
        child.once("close", () => (clearTimeout(t), done()));
      });
    l.log.end();
    view.urls = [...l.log.urls];
    // Остановку доводит halt: он знает, всё ли снято
    if (l.stopped) return;
    view.code = code;
    const left = child.pid ? await this.d.resources.remains(l.runId) : [];
    if (l.stopped) return;
    view.endedAt = at;
    view.outcome = code === 0 ? "ok" : "failed";
    // Снимка нет — неизвестно, осталось ли что: команда держится под учётом, перепроверит тик
    view.left = left ?? ["не удалось проверить"];
    this.settle(l, view.left.length ? "left" : "done");
    const took = at - view.startedAt;
    if (took >= NOTICE_MS)
      this.d.notice?.({
        tone: view.outcome === "ok" ? "lime" : "coral",
        title: view.outcome === "ok" ? `«${view.title}» — готово` : `«${view.title}» — не прошло${code === null ? "" : `, код ${code}`}`,
        detail: `${view.projectName} · ${secs(took)}`,
        href: `#/p/${encodeURIComponent(view.project)}`,
      });
  }

  private settle(l: Live, state: "left" | "done") {
    l.view.state = state;
    l.view.gb = null;
    if (state === "done") {
      l.view.left = [];
      l.child.stdout?.destroy();
      l.child.stderr?.destroy();
    }
    this.store();
    this.tell();
  }

  /** Остановить: снимается всё дерево. Ответ — когда проверено, что процессов нет. */
  async stop(id: string, command: unknown): Promise<{ ok: true }> {
    const l = typeof command === "string" ? this.runs.get(key(id, command))?.live : null;
    if (!l || l.view.state === "done") throw fail("Команда уже не работает.", 409);
    if (l.view.state === "stopping") throw fail("Уже останавливаю.", 409);
    await this.halt(l, "stopped");
    return { ok: true };
  }

  private async halt(l: Live, outcome: "stopped" | "restart"): Promise<void> {
    const { view } = l;
    // Кончилась сама, но оставила программы: исход уже известен, остановка его не меняет
    const ran = view.endedAt === null;
    l.stopped = true;
    view.state = "stopping";
    this.tell();
    const left = l.child.pid ? await this.d.resources.cut(l.runId) : [];
    // Снимок процессов не получен: снимаем хотя бы корень и говорим, что проверить не вышло
    if (left === null) l.child.kill();
    if (ran) {
      view.endedAt = this.now();
      view.outcome = outcome;
    }
    view.left = left === null ? ["не удалось проверить"] : [...new Set(left)];
    view.note = left === null ? "Windows не отдала список процессов: снята сама команда, её дочерние программы могли остаться." : left.length ? "Снялось не всё. Попробуй остановить ещё раз." : null;
    this.settle(l, view.left.length ? "left" : "done");
  }

  /** Тик ядра: память команд и не закрылось ли оставленное само. */
  async tick(): Promise<void> {
    let news = await this.recover();
    for (const { live: l } of [...this.runs.values()]) {
      if (!l) continue;
      if (l.view.state === "left") {
        const left = await this.d.resources.remains(l.runId);
        if (l.view.state !== "left" || left === null || left.join() === l.view.left.join()) continue;
        l.view.left = left;
        if (left.length) news = true;
        else {
          l.view.note = null;
          this.settle(l, "done");
        }
      } else if (l.view.state === "running") {
        const u = this.d.resources.usage(l.runId);
        const now = u ? Math.round((u.bytes / 1024 ** 3) * 10) / 10 : null;
        if (now === l.view.gb) continue;
        l.view.gb = now;
        news = true;
      }
    }
    if (news) this.tell();
  }

  /** Команды, которые шли, когда прошлое ядро упало: учёт снимает их и говорит, снял ли. true — есть что сказать панели. */
  private async recover(): Promise<boolean> {
    const fates = await this.d.resources.recover();
    let news = false;
    for (const r of this.runs.values()) {
      const fate = r.runId && !r.live ? fates.get(r.runId) : undefined;
      if (fate === undefined || r.settled === undefined) continue;
      news = true;
      if (fate === "unknown") r.view.note = CRASHED;
      else if (fate.length) r.view.note = `От прошлого запуска ещё работает: ${fate.join(", ")}. Jarvis снимает.`;
      else {
        r.view.outcome = r.settled;
        r.view.note = null;
        r.settled = undefined;
      }
    }
    if (news) this.store();
    return news;
  }

  /** Ядро уходит: команды снимаются вместе с ним, иначе они остались бы без имени и кнопки. */
  async shutdown(): Promise<void> {
    this.closing = true;
    const live = [...this.runs.values()].flatMap(({ live: l }) => (l && l.view.state !== "done" ? [l] : []));
    if (!live.length) return;
    await Promise.race([Promise.all(live.map((l) => this.halt(l, "restart"))), new Promise((r) => setTimeout(r, SHUTDOWN_MS))]);
  }

  /** Вывод последнего запуска; rev прежний — только он: панель спрашивает часто. */
  log(id: string, command: string, rev: number): { rev: number; text?: string; dropped?: boolean } {
    const l = this.runs.get(key(id, command))?.live;
    if (!l) return { rev: 0, text: "", dropped: false };
    return l.log.rev === rev ? { rev } : { rev: l.log.rev, text: l.log.text(), dropped: !!l.log.dropped };
  }

  /** Все последние запуски: снимок и событие actions. */
  all(): ActionRun[] {
    return [...this.runs.values()].map(({ view }) => ({ ...view }));
  }

  private tell() {
    this.d.changed(this.all());
  }

  /** Те же запуски для файла: с номером в учёте и портами. */
  private saved() {
    return [...this.runs.values()].map(({ view, runId, ports }) => ({ ...view, run: runId, ports }));
  }

  // ---------- файл ----------

  private load() {
    let raw: unknown;
    try {
      raw = readJson(this.d.file);
    } catch (e) {
      // Испорченный откладывается копией, занятый — нет: он прочитается в другой раз, и писать поверх него нельзя
      try {
        if (!(e instanceof DamagedFile)) throw e;
        this.problem = `Список своих команд был испорчен и начат заново. Прежний файл отложен рядом: ${keepBroken(this.d.file)}.`;
      } catch {
        this.problem = `Свои команды не прочитаны (${(e as Error).message}): правки не сохранятся до перезапуска Jarvis.`;
        this.readOnly = true;
      }
      console.error("[actions]", this.problem);
      return;
    }
    const rec = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
    const arr = (v: unknown) => (Array.isArray(v) ? (v as unknown[]) : []);
    const s = (v: unknown): v is string => typeof v === "string";
    for (const [id, v] of Object.entries(rec(rec(raw).projects))) {
      const own = arr(rec(v).own).map(rec).filter((c) => s(c.id) && s(c.title) && s(c.command) && s(c.dir));
      this.lists[id] = { own: own as unknown as OwnCommand[], hidden: arr(rec(v).hidden).filter(s) };
    }
    for (const r of arr(rec(raw).last).map(rec)) {
      if (![r.project, r.projectName, r.command, r.title, r.text].every(s) || typeof r.startedAt !== "number") continue;
      const was = r as unknown as ActionRun;
      const ended = typeof was.endedAt === "number" ? was.endedAt : null;
      // Записана не законченной — ядро ушло посреди команды: снята ли она, скажет учёт на первом тике (recover)
      const cut = was.state !== "done";
      const outcome = was.outcome ?? null;
      this.runs.set(key(was.project, was.command), {
        live: null,
        runId: s(r.run) ? r.run : null,
        ports: arr(r.ports).filter((n): n is number => Number.isInteger(n)),
        ...(cut ? { settled: ended === null ? "restart" : outcome } : {}),
        view: {
          project: was.project, projectName: was.projectName, command: was.command, title: was.title, text: was.text, startedAt: was.startedAt,
          state: "done", left: [], urls: [], gb: null, code: was.code ?? null, endedAt: ended,
          note: cut || outcome === "unknown" ? CRASHED : null, outcome: cut ? "unknown" : outcome,
        },
      });
    }
  }

  /** Записать список и исходы. С проектом — сначала новый список на диск: не записалось — отказ, и в памяти всё как было. */
  private store(id?: string, list?: ProjectList) {
    if (this.readOnly) {
      if (id) throw fail(this.problem!, 409);
      return;
    }
    const projects = { ...this.lists };
    if (id && list) {
      if (list.own.length || list.hidden.length) projects[id] = list;
      else delete projects[id];
    }
    try {
      writeAtomic(this.d.file, JSON.stringify({ projects, last: this.saved() }, null, 1));
    } catch (e) {
      if (id) throw fail(`Не сохранилось: ${(e as Error).message}`, 409);
      return void console.error("[actions]", (e as Error).message);
    }
    this.lists = projects;
  }
}
