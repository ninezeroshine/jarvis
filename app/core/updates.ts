// Обновления программ, на которых работает Jarvis: раз в сутки сверяет установленную версию с последней и показывает
// владельцу команду. Сам ничего не ставит: новая версия программы может изменить поведение агентов, и момент
// обновления выбирает владелец. Наружу уходит только имя пакета в адресе — ни версии, ни данных о пользователе.
import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { cleanEnv } from "./env.ts";
import { fail } from "./errors.ts";
import { readJson, writeAtomic } from "./files.ts";
import { paths } from "./paths.ts";
import { Capabilities, type Choice } from "./capabilities.ts";
import type { Engines } from "./engines/types.ts";
import { caddyExe, caddyVersion, VERSION as CADDY } from "./remote/caddy.ts";

const IDS = ["sdk", "claude", "codex", "agy", "caddy", "jarvis"] as const;
export type UpdateId = (typeof IDS)[number];
export const isUpdateId = (v: unknown): v is UpdateId => (IDS as readonly unknown[]).includes(v);

export interface UpdateItem {
  engine?: string;
  id: UpdateId;
  title: string;
  /** Установленная версия; null — узнать не вышло. */
  installed: string | null;
  /** Последняя вышедшая; null — источник не ответил. */
  latest: string | null;
  /** Версия, с которой проверен этот Jarvis. */
  tested: string | null;
  behind: boolean;
  /** Сменилась первая цифра: читать список изменений перед обновлением. */
  major: boolean;
  /** Что выполнить владельцу; {version} уже подставлена. */
  command: string;
  notesUrl: string;
  note: string | null;
}
export interface UpdatesView {
  capabilities?: ReturnType<Capabilities["view"]> & { project: string | null };
  on: boolean;
  items: UpdateItem[];
  checkedAt: number | null;
  error: string | null;
  /** О чём ещё не говорили владельцу: у этих строк показать уведомление. */
  fresh: UpdateId[];
}

interface Source {
  id: UpdateId;
  title: string;
  /** Движок, без которого строка не нужна; null — нужна всегда. */
  engine: string | null;
  tested: string | null;
  command: (latest: string) => string;
  notesUrl: string;
  /** Строка вместо запроса — версия закреплена в самом Jarvis: за ней в сеть не ходят. */
  latest: string | ((get: Get) => Promise<string | null>);
  /** Нужна ли строка сейчас; нет поля — нужна. */
  when?: () => boolean;
  /** Что сказать об отставшей. */
  hint?: string;
}
/** Запрос JSON по адресу; ошибка сети или не-200 — исключение. */
export type Get = (url: string) => Promise<unknown>;

const text = (v: unknown): string | null => (typeof v === "string" && /^v?\d+\.\d+/.test(v.trim()) ? v.trim().replace(/^v/, "") : null);
const npm = (name: string) => async (get: Get) => text(((await get(`https://registry.npmjs.org/-/package/${name}/dist-tags`)) as { latest?: unknown }).latest);
const release = (repo: string) => async (get: Get) => text(((await get(`https://api.github.com/repos/${repo}/releases/latest`)) as { tag_name?: unknown }).tag_name);

/** Папка доступа издалека в данных ядра: там стоит программа связи. */
const REMOTE = path.join(paths.data, "remote");
const AGY_MANIFEST = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app/manifests/windows_amd64.json";

export const SOURCES: Source[] = [
  {
    id: "sdk",
    title: "Claude внутри Jarvis (Agent SDK)",
    engine: "claude",
    tested: "0.3.358",
    command: (v) => `npm install --save-exact @anthropic-ai/claude-agent-sdk@${v}; if ($?) { npm run check }`,
    notesUrl: "https://github.com/anthropics/claude-agent-sdk-typescript/blob/main/CHANGELOG.md",
    latest: npm("@anthropic-ai/claude-agent-sdk"),
  },
  {
    id: "claude",
    title: "Claude Code в терминале",
    engine: "claude",
    tested: "2.1.358",
    command: () => "claude update",
    notesUrl: "https://github.com/anthropics/claude-code/blob/main/CHANGELOG.md",
    latest: npm("@anthropic-ai/claude-code"),
  },
  {
    id: "codex",
    title: "ChatGPT (Codex CLI)",
    engine: "codex",
    tested: "0.180.0",
    command: () => "npm install -g @openai/codex",
    notesUrl: "https://github.com/openai/codex/releases",
    latest: npm("@openai/codex"),
  },
  {
    id: "agy",
    title: "Gemini (Antigravity CLI)",
    engine: "antigravity",
    tested: "1.6.1",
    command: () => "agy update",
    notesUrl: "https://github.com/google-antigravity/antigravity-cli/releases",
    // Свой манифест обновлений программы; GitHub — запасной: у него жёсткий потолок запросов без входа
    latest: async (get) => {
      const own = await get(AGY_MANIFEST).then((m) => text((m as { version?: unknown }).version), () => null);
      return own ?? release("google-antigravity/antigravity-cli")(get);
    },
  },
  {
    // Ставит её сам Jarvis и только закреплённую: отстать она может лишь от него
    id: "caddy",
    title: "Программа связи для доступа издалека (Caddy)",
    engine: null,
    tested: CADDY,
    command: () => "npm run remote:caddy",
    notesUrl: "https://github.com/caddyserver/caddy/releases",
    latest: CADDY,
    when: () => fs.existsSync(caddyExe(REMOTE)),
    hint: "Проще кнопкой: «Доступ издалека», «Заменить программу связи»",
  },
];

/** Сравнить версии по числам: 0.10 новее 0.9; предварительная («1.2.0-rc.1») старше такой же готовой. */
export function compareVersions(a: string, b: string): number {
  const parse = (v: string) => {
    const [core = "", pre] = v.replace(/^v/, "").split(/-(.*)/s);
    return { n: core.split(".").map((x) => Number.parseInt(x, 10) || 0), pre };
  };
  const x = parse(a);
  const y = parse(b);
  for (let i = 0; i < Math.max(x.n.length, y.n.length); i++) {
    const d = (x.n[i] ?? 0) - (y.n[i] ?? 0);
    if (d) return Math.sign(d);
  }
  return x.pre === y.pre ? 0 : x.pre === undefined ? 1 : y.pre === undefined ? -1 : x.pre.localeCompare(y.pre, "en", { numeric: true });
}

/** Версия из ответа «программа --version»: первое число с точками. */
export const versionIn = (out: string): string | null => /\d+\.\d+(?:\.\d+)*(?:-[\w.]+)?/.exec(out)?.[0] ?? null;

/** Спросить версию у программы из PATH. Имя — только из этого модуля: в командный процессор чужой текст не попадает. */
function programVersion(command: "claude" | "codex" | "agy"): Promise<string | null> {
  return new Promise((resolve) => {
    const child = spawn(process.platform === "win32" ? `${command}.exe --version || ${command}.cmd --version` : `${command} --version`, {
      shell: true,
      windowsHide: true,
      env: cleanEnv(),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 20e3,
    });
    let out = "";
    child.stdout.setEncoding("utf8").on("data", (s: string) => void (out += s));
    child.on("error", () => resolve(null));
    child.on("close", () => resolve(versionIn(out)));
  });
}

const APP = path.resolve(import.meta.dirname, "..");
function packageAt(dir: string): { version?: unknown; repository?: unknown } | null {
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { version?: unknown; repository?: unknown };
  } catch {
    return null;
  }
}
/** «владелец/имя» репозитория этого Jarvis на GitHub из package.json; null — не указан, строки о нём нет. */
export function repoOf(pkg: { repository?: unknown } | null): string | null {
  const r = pkg?.repository;
  const url = typeof r === "string" ? r : r && typeof r === "object" ? String((r as { url?: unknown }).url ?? "") : "";
  return /github(?:\.com[/:]|:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(url)?.[1] ?? null;
}

export async function installedVersion(id: UpdateId): Promise<string | null> {
  if (id === "sdk") return text(packageAt(path.join(APP, "node_modules", "@anthropic-ai", "claude-agent-sdk"))?.version);
  if (id === "jarvis") return text(packageAt(APP)?.version);
  if (id === "caddy") return caddyVersion(REMOTE);
  return programVersion(id);
}

const getJson: Get = async (url) => {
  const res = await fetch(url, { headers: { "user-agent": "jarvis-panel", accept: "application/json" }, signal: AbortSignal.timeout(10e3), redirect: "error" });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
};

const DAY = 24 * 3600e3;
const RETRY = 3600e3;

interface Saved {
  checkedAt: number | null;
  latest: Partial<Record<UpdateId, string>>;
  /** Версия, о которой владелец уже закрыл уведомление. */
  dismissed: Partial<Record<UpdateId, string>>;
}
const versions = (v: unknown): Partial<Record<UpdateId, string>> =>
  v && typeof v === "object" ? (Object.fromEntries(Object.entries(v).filter(([, x]) => text(x) !== null)) as Partial<Record<UpdateId, string>>) : {};

export interface UpdatesDeps {
  capabilities?: { engines: Engines; choices: () => Choice[]; project: () => string | null; file?: string };
  /** Выключатель проверки: выключена — ядро не ходит за версиями в сеть ни по таймеру, ни по кнопке. */
  enabled: () => boolean;
  /** Включён ли движок: о программе, которой Jarvis не пользуется, не напоминаем. */
  engineOn: (id: string) => boolean;
  changed: (v: UpdatesView) => void;
  file?: string;
  get?: Get;
  installed?: (id: UpdateId) => Promise<string | null>;
  now?: () => number;
  sources?: Source[];
}

export class Updates {
  private readonly capabilities?: Capabilities;
  private readonly d: UpdatesDeps;
  private readonly file: string;
  private readonly now: () => number;
  private readonly sources: Source[];
  private saved: Saved = { checkedAt: null, latest: {}, dismissed: {} };
  private have: Partial<Record<UpdateId, string | null>> = {};
  private error: string | null = null;
  private triedAt = 0;
  private running: Promise<UpdatesView> | null = null;

  constructor(d: UpdatesDeps) {
    this.d = d;
    if (d.capabilities) this.capabilities = new Capabilities({ ...d.capabilities, changed: () => d.changed(this.view()) });
    this.file = d.file ?? path.join(paths.data, "updates.json");
    this.now = d.now ?? Date.now;
    this.sources = d.sources ?? [...SOURCES, ...selfSource()];
    try {
      const raw = readJson(this.file) as Partial<Saved> | null;
      if (raw) this.saved = { checkedAt: typeof raw.checkedAt === "number" ? raw.checkedAt : null, latest: versions(raw.latest), dismissed: versions(raw.dismissed) };
    } catch {
      // Кэш проверки повреждён: следующая проверка соберёт его заново, терять в нём нечего
    }
  }

  private wanted(): Source[] {
    return this.sources.filter((s) => (s.engine === null || this.d.engineOn(s.engine)) && (s.when?.() ?? true));
  }

  private latest(s: Source): string | null {
    return typeof s.latest === "string" ? s.latest : (this.saved.latest[s.id] ?? null);
  }

  view(): UpdatesView {
    const items = this.wanted().map((s): UpdateItem => {
      const installed = this.have[s.id] ?? null;
      const latest = this.latest(s);
      const behind = !!installed && !!latest && compareVersions(latest, installed) > 0;
      const newer = !!installed && !!s.tested && compareVersions(installed, s.tested) > 0;
      return {
        id: s.id,
        ...(s.engine ? { engine: s.engine } : {}),
        title: s.title,
        installed,
        latest,
        tested: s.tested,
        behind,
        major: behind && installed!.split(".")[0] !== latest!.split(".")[0],
        command: s.command(latest ?? "latest"),
        notesUrl: s.notesUrl,
        note: newer ? "Новее той, с которой проверен этот Jarvis: если что-то сломалось, причина может быть здесь" : behind ? (s.hint ?? null) : null,
      };
    });
    const fresh = items.filter((i) => i.behind && this.saved.dismissed[i.id] !== i.latest).map((i) => i.id);
    const v: UpdatesView = { on: this.d.enabled(), items, checkedAt: this.saved.checkedAt, error: this.error, fresh };
    if (this.capabilities && this.d.capabilities) v.capabilities = { ...this.capabilities.view(), project: this.d.capabilities.project() };
    return v;
  }

  /** Раз в сутки, а после сбоя сети — не чаще раза в час. Зовётся таймером ядра. */
  async tick(): Promise<void> {
    const t = this.now();
    const due = this.saved.checkedAt === null || t - this.saved.checkedAt >= DAY || this.saved.checkedAt > t;
    const tired = this.triedAt && t - this.triedAt < RETRY && t >= this.triedAt;
    if (this.d.enabled() && due && !tired) await this.check();
    // Установленное узнаём и без сети: после перезапуска ядра и включения подписки таблица не должна пустовать до завтра
    else if (this.wanted().some((s) => !(s.id in this.have))) await this.readInstalled();
  }

  private async readInstalled(): Promise<void> {
    const ask = this.d.installed ?? installedVersion;
    const got = await Promise.all(this.wanted().map(async (s) => [s.id, await ask(s.id).catch(() => null)] as const));
    this.have = { ...this.have, ...Object.fromEntries(got) };
    // Лишь у Codex версия из PATH относится к рабочему процессу и каталог можно получить без начала сессии.
    const codex = got.find(([id]) => id === "codex")?.[1];
    if (codex) await this.capabilities?.refresh("codex", codex);
    this.d.changed(this.view());
  }

  /** Проверить сейчас. Повторный вызов во время проверки ждёт её же. */
  async check(): Promise<UpdatesView> {
    if (!this.d.enabled()) throw fail("Проверка обновлений выключена: включи «Проверять раз в день»", 409);
    this.running ??= this.run().finally(() => (this.running = null));
    return this.running;
  }

  private async run(): Promise<UpdatesView> {
    this.triedAt = this.now();
    const get = this.d.get ?? getJson;
    const list = this.wanted().flatMap((s) => (typeof s.latest === "string" ? [] : [{ id: s.id, title: s.title, latest: s.latest }]));
    const [found] = await Promise.all([Promise.all(list.map(async (s) => [s, await s.latest(get).catch(() => null)] as const)), this.readInstalled()]);
    const missed = found.filter(([, v]) => v === null).map(([s]) => s.title);
    for (const [s, v] of found) if (v) this.saved.latest[s.id] = v;
    this.error = missed.length ? `Не удалось узнать последнюю версию: ${missed.join(", ")}` : null;
    // Ни один источник не ответил — сети нет: сутки не отсчитываем, повтор через час
    if (missed.length < list.length) this.saved.checkedAt = this.now();
    this.save();
    const v = this.view();
    this.d.changed(v);
    return v;
  }

  /** Владелец закрыл уведомление об этой версии: о ней больше не напоминаем, о следующей — скажем. */
  dismiss(id: UpdateId, version: string): UpdatesView {
    const source = this.sources.find(s => s.id === id);
    if (source?.engine && version.startsWith("installed/")) this.capabilities?.dismiss(source.engine, version.slice("installed/".length));
    if (source && this.latest(source) === version) {
      this.saved.dismissed[id] = version;
      this.save();
    }
    const v = this.view();
    this.d.changed(v);
    return v;
  }

  private save(): void {
    try {
      writeAtomic(this.file, JSON.stringify(this.saved, null, 1));
    } catch (e) {
      console.error("Обновления: не записал updates.json:", (e as Error).message);
    }
  }
}

function selfSource(): Source[] {
  const repo = repoOf(packageAt(APP));
  if (!repo) return [];
  return [{
    id: "jarvis",
    title: "Jarvis",
    engine: null,
    tested: null,
    command: () => "git pull; if ($?) { powershell -ExecutionPolicy Bypass -File install.ps1 }",
    hint: `Выполни в PowerShell в папке ${path.dirname(APP)}. Установщик попросит выключить Jarvis и дождётся этого`,
    notesUrl: `https://github.com/${repo}/releases`,
    latest: release(repo),
  }];
}
