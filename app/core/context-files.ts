// «Что знает разговор»: какие правила и память получит новый разговор в папке проекта. У каждой программы набор свой, и
// порядок поиска здесь повторяет её собственный (сверено живыми пробами 2026-12-26, docs/boundaries/actions.md).
// Открыть и поправить можно только файл из показанного списка: сервер собирает его заново на каждый запрос.
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fail } from "./errors.ts";
import { writeAtomic } from "./files.ts";
import { commonDir, gitRoot, settingRoots } from "./owned.ts";
import { AGENTS_NAMES, insideDir, paths, placeKey } from "./paths.ts";
import { isSecretPath, isTokenPath, isVaultName } from "./policy.ts";
import { maskVault } from "./redact.ts";
import { kernelPage, leadRules } from "./tools/memory.ts";

export type ContextProgram = "claude" | "codex" | "gemini" | "jarvis";
/** start — в каждом новом разговоре; part — только начало; demand — по мере надобности; off — не читается. */
export type ContextLoad = "start" | "part" | "demand" | "off";

export interface ContextFile {
  path: string;
  /** Имя для строки: от папки проекта, от домашней папки или полный путь. */
  name: string;
  /** Откуда файл, словами. */
  from: string;
  load: ContextLoad;
  /** Почему не целиком или не читается. */
  why: string | null;
  bytes: number;
  /** Примерно столько токенов займёт прочитанная часть. */
  tokens: number;
  /** Его вставил другой файл строкой «@путь». */
  via: string | null;
  /** Не открывается здесь совсем: почему. */
  locked: string | null;
  /** Открывается только для просмотра: почему. */
  viewOnly: string | null;
}
export interface ContextSet {
  program: ContextProgram;
  title: string;
  /** Чего ждать от этой программы: одна-две фразы. */
  note: string;
  files: ContextFile[];
  /** Сумма прочитанного на старте. */
  tokens: number;
  /** У Джарвиса: что получает ведущий на каждой программе. Это не то же, что исполнитель на ней: папка и настройки другие. */
  leads?: ContextSet[];
}

export interface ContextDeps {
  projects: () => readonly { id: string; path: string | null; slug?: string | null; kind: string }[];
  home?: string;
  memory?: string;
  /** Правила, которые ставит администратор машины. */
  managed?: string;
  /** Файлы, которые ядро прячет от ведущего на Claude (LEAD_MD_EXCLUDES в core/control.ts). */
  leadExcludes?: readonly string[];
  /** Папка данных ядра: из неё сюда ничего не попадает. */
  data?: string;
  /** Выше этой папки правила не ищутся; нет — до корня диска, как у самой программы. */
  top?: string;
}

const FILE_MAX = 512 * 1024;
const IMPORT_DEPTH = 4;
const MEMORY_LINES = 200;
const MEMORY_BYTES = 25 * 1024;
const CODEX_BYTES = 32 * 1024;
const LIST_MAX = 400;
const EDITABLE = /\.(md|mdc|txt)$/i;
const OUTSIDE = "Файл лежит вне папки проекта, а попал сюда только строкой «@» из правил проекта: здесь его можно посмотреть, правь его в редакторе.";
const KERNEL_PAGE = "Эту страницу собирает Jarvis: правка пропала бы при следующей сборке.";

const clean = (s: string) => s.replace(/^\uFEFF/, "");
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
/** Кириллица дробится мельче латиницы: замер на правилах владельца — 2,3 знака на токен против 3,6. */
export function tokensOf(text: string): number {
  const cyr = text.match(/[\u0400-\u04ff]/g)?.length ?? 0;
  return Math.round(cyr / 2.1 + (text.length - cyr) / 3.6);
}

function readText(file: string): string {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= FILE_MAX * 4 ? clean(fs.readFileSync(file, "utf8")) : "";
  } catch {
    return "";
  }
}
const isFile = (f: string) => !!fs.statSync(f, { throwIfNoEntry: false })?.isFile();
function readObj(file: string): Record<string, unknown> {
  try {
    const v: unknown = JSON.parse(readText(file) || "{}");
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** Файлы правил в папке и вложенных: .md, по имени. Ссылки на папки не раскрываются. */
function mdIn(dir: string, deep: boolean): string[] {
  let list: fs.Dirent[];
  try {
    list = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
  } catch {
    return [];
  }
  return list.flatMap((e) => {
    const f = path.join(dir, e.name);
    if (e.isDirectory()) return deep ? mdIn(f, true) : [];
    return /\.md$/i.test(e.name) && isFile(f) ? [f] : [];
  });
}

/** Шапка файла (--- … ---): значение поля строкой, "" — поле есть, но списком ниже; null — поля нет. */
function front(text: string, field: string): string | null {
  const head = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1];
  const m = head && new RegExp(String.raw`^${field}\s*:[ \t]*(.*)$`, "m").exec(head);
  return m ? m[1]!.trim().replace(/^["']|["']$/g, "") : null;
}

/** Строки «@путь» в тексте; в коде, кавычках-коде и комментариях HTML они не считаются, знак препинания после пути — не его часть. */
export function importsOf(text: string): string[] {
  const bare = text.replace(/^(```|~~~)[\s\S]*?^\1[^\n]*$/gm, "").replace(/`[^`\n]*`/g, "").replace(/<!--[\s\S]*?-->/g, "");
  return [...new Set([...bare.matchAll(/(?:^|\s)@((?:\\ |[^\s\\])+)/g)].map((m) => m[1]!.replace(/\\ /g, " ").replace(/#.*$/, "").replace(/[.,;:!?)]+$/, "")).filter((p) => /[./]/.test(p)))];
}

/**
 * Новый текст с переводами строк прежнего файла: панель правит с «\n», а в файле бывает CRLF и смесь. Нетронутые строки
 * сохраняют свой перевод, новые берут преобладающий — в git видна только сама правка.
 */
export function keepEol(old: string, text: string): string {
  const was = old.split("\n");
  const body = was.map((l) => l.replace(/\r$/, ""));
  const crlf = was.map((l, i) => i < was.length - 1 && l.endsWith("\r"));
  const most = crlf.filter(Boolean).length * 2 > was.length - 1;
  const next = text.replace(/\r\n/g, "\n").split("\n");
  let a = 0;
  while (a < body.length && a < next.length && body[a] === next[a]) a++;
  let z = 0;
  while (z < body.length - a && z < next.length - a && body[body.length - 1 - z] === next[next.length - 1 - z]) z++;
  return next.map((l, i) => {
    if (i === next.length - 1) return l;
    const from = i < a ? i : i >= next.length - z ? body.length - (next.length - i) : -1;
    return l + ((from >= 0 && from < was.length - 1 ? crlf[from] : most) ? "\r\n" : "\n");
  }).join("");
}

export class ContextFiles {
  private readonly d: ContextDeps;
  private readonly home: string;
  private readonly memory: string;
  private readonly managed: string;
  private readonly data: string;

  constructor(d: ContextDeps) {
    this.d = d;
    this.home = d.home ?? paths.home;
    this.memory = d.memory ?? paths.memory;
    this.managed = d.managed ?? path.join(process.env.ProgramFiles ?? "C:\\Program Files", "ClaudeCode", "CLAUDE.md");
    this.data = d.data ?? paths.data;
  }

  private project(id: string) {
    const p = this.d.projects().find((x) => x.id === id);
    if (!p) throw fail("Проект не найден", 404);
    if (!p.path || !fs.existsSync(p.path)) throw fail("Папки проекта нет на месте: показать нечего.", 409);
    return { slug: p.slug ?? null, root: path.resolve(p.path) };
  }

  view(id: string): { sets: ContextSet[] } {
    const { root, slug } = this.project(id);
    return { sets: [this.claude(root), this.codex(root), this.gemini(root), this.jarvis(root, slug)] };
  }

  // ---------- что попадает в список ----------

  /** Секретному файлу и файлу с сетевого пути здесь не место — судится и сам путь, и то, куда он ведёт. */
  private closed(file: string): boolean {
    let real: string;
    try {
      real = fs.realpathSync(file);
    } catch {
      return true;
    }
    return [file, real].some((f) => f.startsWith("\\\\") || isSecretPath(f) || isTokenPath(f) || isVaultName(f) || insideDir(placeKey(f), placeKey(this.data)));
  }

  private file(root: string, file: string, from: string, o: Partial<Pick<ContextFile, "load" | "why" | "via" | "viewOnly">> & { shown?: string } = {}): ContextFile | null {
    if (!isFile(file) || this.closed(file)) return null;
    const bytes = fs.statSync(file).size;
    // Имя «rules.md» бывает и у ссылки на сценарий: правка легла бы в него, поэтому судится и цель
    const text = EDITABLE.test(file) && EDITABLE.test(fs.realpathSync(file));
    const page = insideDir(file, this.memory) && kernelPage(path.relative(this.memory, file).replace(/\\/g, "/"));
    const load = o.load ?? "start";
    const inHome = insideDir(file, this.home);
    return {
      path: file, from, load, why: o.why ?? null, via: o.via ?? null, bytes,
      name: (insideDir(file, root) ? path.relative(root, file) : inHome ? `~/${path.relative(this.home, file)}` : file).replace(/\\/g, "/"),
      tokens: load === "off" ? 0 : tokensOf(o.shown ?? readText(file)),
      viewOnly: o.viewOnly ?? (page ? KERNEL_PAGE : null),
      locked: !text ? "Это не текст правил: правь его в редакторе." : bytes > FILE_MAX ? "Файл больше 512 КБ: правь его в редакторе." : null,
    };
  }

  private set(program: ContextProgram, title: string, note: string, files: (ContextFile | null)[]): ContextSet {
    const seen = new Set<string>();
    const list = files.filter((f): f is ContextFile => !!f && !seen.has(placeKey(f.path)) && !!seen.add(placeKey(f.path))).slice(0, LIST_MAX);
    return { program, title, note, files: list, tokens: list.reduce((n, f) => n + (f.load === "start" || f.load === "part" ? f.tokens : 0), 0) };
  }

  // ---------- Claude Code ----------

  /** Файл и всё, что он вставляет строками «@путь». Вставка из-за пределов папки проекта ждёт отдельного разрешения программы. */
  private withImports(root: string, file: string, from: string, personal: boolean, depth = 0, via: string | null = null, chain = new Set<string>()): (ContextFile | null)[] {
    const at = placeKey(file);
    if (chain.has(at)) return [];
    chain.add(at);
    const outside = !!via && !personal && !insideDir(at, placeKey(root));
    const me = this.file(root, file, from, { via, ...(outside ? { load: "off" as const, why: "Лежит вне папки проекта: Claude Code вставит его, только если ты сам разрешил ему это в этом проекте.", viewOnly: OUTSIDE } : {}) });
    if (!me || outside || depth >= IMPORT_DEPTH || !EDITABLE.test(file)) return [me];
    const next = importsOf(readText(file)).flatMap((p) => {
      const abs = /^~[/\\]/.test(p) ? path.join(this.home, p.slice(2)) : path.resolve(path.dirname(file), p);
      return isFile(abs) ? this.withImports(root, abs, from, personal, depth + 1, me.name, chain) : [];
    });
    return [me, ...next];
  }

  private rules(root: string, dir: string, from: string): (ContextFile | null)[] {
    return mdIn(path.join(dir, ".claude", "rules"), true).map((f) => {
      const only = front(readText(f), "paths") !== null;
      return this.file(root, f, from, only ? { load: "demand", why: "Подключается, когда агент открывает файлы, названные в его шапке (paths)." } : {});
    });
  }

  /**
   * lead — разговор Джарвиса или помощника: ядро пускает к нему только настройки уровня проекта и прячет названные файлы,
   * зато домашняя папка для него — обычная папка выше (сверено пробой 2026-12-26).
   */
  private claude(root: string, lead = false): ContextSet {
    const up: string[] = [];
    for (let d = root; ; d = path.dirname(d)) {
      up.unshift(d);
      if (d === path.dirname(d) || d === this.d.top) break;
    }
    const mine = path.join(this.home, ".claude");
    const personal = "Твои общие правила для всех проектов";
    const from = (d: string) => (d !== root ? `Правила папки ${d}` : lead ? "Правила Джарвиса" : "Правила проекта");
    const files: (ContextFile | null)[] = [
      this.file(root, this.managed, "Правила администратора компьютера"),
      ...(lead ? [] : [...this.withImports(root, path.join(mine, "CLAUDE.md"), personal, true), ...this.rules(root, this.home, personal)]),
    ];
    let own = false;
    for (const d of up) {
      // ~/.claude/CLAUDE.md на пути вверх — это уже названные личные правила
      const named = d === this.home && !lead;
      const names = ["CLAUDE.md", ...(named ? [] : [path.join(".claude", "CLAUDE.md")])];
      for (const n of names) {
        if (isFile(path.join(d, n))) own = true;
        files.push(...this.withImports(root, path.join(d, n), from(d), false));
      }
      if (!named) files.push(...this.rules(root, d, from(d)));
      if (lead) continue;
      if (isFile(path.join(d, "CLAUDE.local.md"))) own = true;
      files.push(...this.withImports(root, path.join(d, "CLAUDE.local.md"), `${from(d)}, только твои (в git не уходят)`, false));
    }

    const project = path.join(root, ".claude", "settings.json");
    const conf = (lead ? [project] : [path.join(mine, "settings.json"), project, path.join(root, ".claude", "settings.local.json")]).map(readObj);
    const plugin = (conf[0]!.pluginConfigs as Record<string, { options?: { instructionFiles?: unknown } }> | undefined)?.["cc-plugin-agents-md@builtin"];
    const mode = plugin?.options?.instructionFiles;
    const reads = mode === "claude-md-and-agents-md" || (mode !== "claude-md" && mode !== "managed-only" && !own);
    for (const d of up)
      files.push(this.file(root, path.join(d, "AGENTS.md"), from(d), reads ? {} : { load: "off", why: own && !mode ? "Claude Code берёт AGENTS.md, только когда ни в проекте, ни в папках выше нет CLAUDE.md." : "Чтение AGENTS.md выключено в настройках Claude Code." }));

    const auto = conf.map((c) => c.autoMemoryEnabled).filter((v) => typeof v === "boolean").at(-1) !== false;
    if (auto) files.push(...this.claudeMemory(root));
    const excludes = conf.some((c) => Array.isArray(c.claudeMdExcludes) && c.claudeMdExcludes.length);
    const note = [
      "Читает CLAUDE.md проекта и всех папок над ним, твои общие правила и свою память.",
      ...(auto ? [] : ["Память выключена в настройках Claude Code."]),
      ...(mode === "managed-only" ? ["В настройках Claude Code оставлены только правила администратора: остальные файлы он не читает."] : []),
      ...(excludes ? ["В настройках Claude Code часть файлов исключена (claudeMdExcludes): они могут не загрузиться."] : []),
    ].join(" ");
    if (lead) {
      const hidden = new Set((this.d.leadExcludes ?? []).map(placeKey));
      const cut = files.map((f) => (f && hidden.has(placeKey(f.path)) ? { ...f, load: "off" as const, tokens: 0, why: "Jarvis не даёт этот файл ведущему: он написан для других разговоров." } : f));
      return this.set("claude", "На Claude", "Читает свои правила из папки памяти, CLAUDE.md папок над ней и память Claude Code. Файл правил проекта, о котором идёт речь, сам не получает.", cut);
    }
    return this.set("claude", "Claude", note, files);
  }

  private claudeMemory(root: string): (ContextFile | null)[] {
    // Память одна на репозиторий: рабочие копии пишут в папку основной
    const top = gitRoot(root);
    const common = top && commonDir(top);
    const owner = common && path.basename(common).toLowerCase() === ".git" ? path.dirname(common) : (top ?? root);
    const dir = path.join(this.home, ".claude", "projects", owner.replace(/[^a-zA-Z0-9]/g, "-"), "memory");
    const index = path.join(dir, "MEMORY.md");
    const text = readText(index);
    let shown = text.split("\n").slice(0, MEMORY_LINES).join("\n");
    if (Buffer.byteLength(shown) > MEMORY_BYTES) shown = Buffer.from(shown).subarray(0, MEMORY_BYTES).toString("utf8");
    const from = "Память Claude Code об этом проекте";
    return [
      this.file(root, index, from, shown.length < text.trimEnd().length ? { load: "part", why: "Загружаются первые 200 строк или 25 КБ, остальное — нет.", shown } : {}),
      ...mdIn(dir, true).filter((f) => f !== index).map((f) => this.file(root, f, from, { load: "demand", why: "Заметка памяти: агент открывает её сам, когда она к делу." })),
    ];
  }

  // ---------- Codex ----------

  private codex(root: string): ContextSet {
    const first = (dir: string) => ["AGENTS.override.md", "AGENTS.md"].map((n) => path.join(dir, n)).find(isFile);
    const files: (ContextFile | null)[] = [];
    const own = first(path.join(this.home, ".jarvis", "engines", "codex"));
    if (own) files.push(this.file(root, own, "Общие правила Codex в Jarvis"));
    let room = CODEX_BYTES;
    for (const d of settingRoots(root).reverse()) {
      const f = first(d);
      if (!f) continue;
      const from = d === root ? "Правила проекта" : `Правила папки ${d}`;
      const raw = Buffer.from(readText(f));
      const o = raw.length <= room ? {} : room > 0 ? { load: "part" as const, why: "Codex берёт из правил проекта не больше 32 КБ на всех: конец файла обрезан.", shown: raw.subarray(0, room).toString("utf8") } : { load: "off" as const, why: "Не поместился: 32 КБ заняли правила папок выше." };
      room = Math.max(0, room - raw.length);
      files.push(this.file(root, f, from, o));
      if (path.basename(f) === "AGENTS.override.md") files.push(this.file(root, path.join(d, "AGENTS.md"), from, { load: "off", why: "Рядом лежит AGENTS.override.md: Codex читает его вместо этого файла." }));
    }
    const note = `Читает AGENTS.md. CLAUDE.md и память Claude не видит${files.length ? "" : ", а AGENTS.md в проекте нет: новый разговор начнётся без правил проекта"}. Личные правила из ~/.codex в запуски Jarvis не попадают.`;
    return this.set("codex", "Codex", note, files);
  }

  // ---------- Gemini (Antigravity) ----------

  private gemini(root: string): ContextSet {
    const own = path.join(this.home, ".jarvis", "engines", "antigravity");
    const rule = (f: string, from: string) => {
      const text = readText(f);
      const how = front(text, "trigger");
      if (how === null || how === "always_on") return this.file(root, f, from);
      const why = how === "glob" ? "Подключается, когда агент работает с файлами, названными в его шапке." : how === "manual" ? "Подключается, только когда его назвали в разговоре." : "Агент видит только описание, а сам текст открывает, если решит, что он к делу.";
      return this.file(root, f, from, { load: "demand", why });
    };
    const general = "Общие правила Gemini в Jarvis";
    const files: (ContextFile | null)[] = [own, path.join(own, "config")].flatMap((d) => ["AGENTS.md", "GEMINI.md"].map((n) => this.file(root, path.join(d, n), general)));
    files.push(...mdIn(path.join(own, "config", "rules"), false).map((f) => rule(f, general)));
    for (const d of settingRoots(root).reverse()) {
      const from = d === root ? "Правила проекта" : `Правила папки ${d}`;
      files.push(...["AGENTS.md", "GEMINI.md"].map((n) => this.file(root, path.join(d, n), from)));
      files.push(...AGENTS_NAMES.flatMap((n) => mdIn(path.join(d, n, "rules"), false)).map((f) => rule(f, from)));
    }
    const note = `Читает AGENTS.md, GEMINI.md и папку .agents/rules. CLAUDE.md и память Claude не видит${files.some(Boolean) ? "" : ", а своих файлов в проекте нет: новый разговор начнётся без правил проекта"}. Личный ~/.gemini в запуски Jarvis не попадает.`;
    return this.set("gemini", "Gemini", note, files);
  }

  // ---------- Джарвис ----------

  private jarvis(root: string, slug: string | null): ContextSet {
    const page = slug && this.file(root, path.join(this.memory, "projects", `${slug}.md`), "Заметки Джарвиса о проекте", { load: "demand", why: "Открывает Джарвис или помощник, когда речь о проекте. Верхний блок ядро переписывает само." });
    const note = page ? "Свои заметки о проекте ведёт Джарвис. Исполнителю они сами не уходят: он знает то, что Джарвис написал в задаче." : "Заметок об этом проекте у Джарвиса ещё нет.";
    return { ...this.set("jarvis", "Джарвис", note, [page || null]), leads: this.leads() };
  }

  /** Разговор самого Джарвиса или помощника идёт в папке памяти; что в него попадает, зависит от программы. */
  private leads(): ContextSet[] {
    const root = path.resolve(this.memory);
    if (!fs.existsSync(root)) return [];
    // Программе без своих правил проекта ядро кладёт их в системную приписку: список — от той же функции
    const given: (ContextFile | null)[] = [];
    leadRules(root, (f, via) => void given.push(this.file(root, f, "Правила Джарвиса: вставляет ядро", { via: via && path.relative(root, via).replace(/\\/g, "/") })));
    const rest = "CLAUDE.md папок выше и память Claude Code не получает. Страницы памяти меняет только инструментом ядра.";
    return [
      this.claude(root, true),
      this.set("codex", "На Codex", `Правила из папки памяти ядро кладёт в начало разговора само. ${rest}`, [...given, ...this.codex(root).files]),
      this.set("gemini", "На Gemini", `Правила из папки памяти ядро кладёт в начало разговора само. ${rest}`, [...given, ...this.gemini(root).files]),
    ];
  }

  // ---------- чтение и правка ----------

  /** Файл из показанного списка — и никакой другой, как бы его ни назвали. */
  private listed(id: string, asked: string): { file: ContextFile; real: string } {
    if (!asked || !path.isAbsolute(asked) || asked.startsWith("\\\\")) throw fail("Такого файла в списке нет.", 404);
    const want = placeKey(asked);
    const same = this.view(id).sets.flatMap((s) => [s, ...(s.leads ?? [])]).flatMap((s) => s.files).filter((f) => placeKey(f.path) === want);
    // Тот же файл бывает и вставкой снаружи, и правилами по праву (папка выше, личные): по праву его и правят
    const file = same.find((f) => !f.viewOnly) ?? same[0];
    if (!file) throw fail("Такого файла в списке нет: его убрали или переименовали. Обнови список.", 404);
    if (file.locked) throw fail(file.locked, 409);
    return { file, real: fs.realpathSync(file.path) };
  }

  /** Байты и текст; seen — отпечаток, с которым панель вернёт правку. */
  private open(real: string) {
    const bytes = fs.readFileSync(real);
    if (bytes.length > FILE_MAX) throw fail("Файл больше 512 КБ: правь его в редакторе.", 409);
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      throw fail("Файл не в UTF-8: сохранение его испортило бы. Правь его в редакторе.", 409);
    }
    return { text, seen: hash(bytes), masked: maskVault(text) !== text };
  }

  read(id: string, asked: string) {
    const { file, real } = this.listed(id, asked);
    const { text, seen, masked } = this.open(real);
    return { path: file.path, name: file.name, text: clean(text).replace(/\r\n/g, "\n"), seen, readOnly: file.viewOnly ?? (masked ? "В файле лежит значение из хранилища ключей: здесь оно скрыто, поэтому правка закрыта. Открой файл в редакторе." : null) };
  }

  write(id: string, asked: string, text: unknown, seen: string) {
    if (typeof text !== "string") throw fail("Нет текста файла.");
    const { file, real } = this.listed(id, asked);
    if (file.viewOnly) throw fail(file.viewOnly, 409);
    const now = this.open(real);
    if (now.masked) throw fail("В файле лежит значение из хранилища ключей: правь его в редакторе.", 409);
    if (now.seen !== seen) throw fail("Файл изменили после того, как ты его открыл. Твоя правка не записана.", 409);
    const bom = now.text.startsWith("\uFEFF") ? "\uFEFF" : "";
    const next = bom + keepEol(clean(now.text), text);
    if (Buffer.byteLength(next) > FILE_MAX) throw fail("Получилось больше 512 КБ: такой файл правил не прочтёт ни одна программа целиком.");
    try {
      writeAtomic(real, next);
    } catch (e) {
      throw fail(`Не сохранилось: ${(e as Error).message}`, 409);
    }
    console.log(`[context] ${file.path}: правка владельца, ${Buffer.byteLength(next)} байт`);
    return { seen: hash(Buffer.from(next)) };
  }
}
