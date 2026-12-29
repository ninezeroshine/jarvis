// Подсчёт карточек «Разрешить» по журналам запусков: какие карточки владелец видит чаще всего, сколько они отклоняются
// и сколько работа ждёт клика. Только читает журналы и печатает сводку: ничего не пишет, в сеть и к ядру не ходит.
// В сводке только числа, виды действий из своего словаря и имена проектов — ни текста команд, ни путей, ни адресов,
// ни заголовков карточек: владелец вставляет её Джарвису в чат.
// Запуск владельцем из своей консоли: node app/core/cardstats.ts [папка журналов]  (по умолчанию — runs в папке данных Jarvis;
// подпапка leads с журналами помощников читается, если есть).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UPLOAD_RULE } from "./browser.ts";
import { CORE_RULE, DATA_RULE, DEPLOY_RULE, DPAPI_RULE, MCP_KEYS_RULE, SSH_RULE, TAILSCALE_RULE, TOKEN_RULE, VAULT_RULE } from "./commands.ts";
import { journalDirs, RUNS_DIR } from "./paths.ts";
import { CARD_RULE, GUARD_RULE } from "./policy.ts";

const DAY = 86400e3;
const OWNER = "жёсткий список";
const CORE = "правила ядра";
const BROWSER = "браузер";
const POWERS = "полномочия Джарвиса";
const OLD_SITE = "новый сайт в браузере";
const OLD_BROWSER = "браузер";

/**
 * Имя правила → вид действия и причина карточки. Имена — те, что пишет политика (CARD_RULE, причины жёсткого списка
 * и правил ядра в core/commands.ts); null у вида — вид берётся по инструменту или заголовку. Имя не из словаря — «прочее».
 */
export const RULES: Record<string, { kind: string | null; reason: string }> = {
  "публикация наружу (git push)": { kind: "git push", reason: OWNER },
  "сброс или переписывание истории git": { kind: "сброс истории git", reason: OWNER },
  "рекурсивное удаление": { kind: "удаление вне временной папки", reason: OWNER },
  [DEPLOY_RULE]: { kind: "выкладка", reason: OWNER },
  "действие в GitHub от твоего имени": { kind: "GitHub от твоего имени", reason: OWNER },
  [SSH_RULE]: { kind: "ssh на сервер", reason: OWNER },
  "разрушительная операция с базой данных": { kind: "база данных", reason: OWNER },
  [CORE_RULE]: { kind: "обращение к ядру Jarvis", reason: CORE },
  [VAULT_RULE]: { kind: "файлы данных Jarvis", reason: CORE },
  [DATA_RULE]: { kind: "файлы данных Jarvis", reason: CORE },
  [CARD_RULE.dataRead]: { kind: "файлы данных Jarvis", reason: CORE },
  [TOKEN_RULE]: { kind: "токен подписки Claude", reason: CORE },
  [MCP_KEYS_RULE]: { kind: "ключи MCP Jarvis", reason: CORE },
  [DPAPI_RULE]: { kind: "расшифровка DPAPI", reason: CORE },
  [TAILSCALE_RULE]: { kind: "связь Tailscale", reason: CORE },
  [CARD_RULE.claudeSettings]: { kind: "настройки Claude Code", reason: CORE },
  [CARD_RULE.jarvisCode]: { kind: "правка кода Jarvis", reason: CARD_RULE.jarvisEdit },
  [GUARD_RULE]: { kind: "настройки программы-исполнителя", reason: "настройки программы" },
  [UPLOAD_RULE]: { kind: "загрузка файлов на сайт", reason: BROWSER },
  // Карточки сайта и прочего браузера ядро больше не кладёт (с 12.12 браузер агентов — chrome-devtools без списка
  // сайтов); имена остаются для журналов до этой даты
  [OLD_SITE]: { kind: null, reason: BROWSER },
  [OLD_BROWSER]: { kind: null, reason: BROWSER },
  [CARD_RULE.raise]: { kind: "автономность Джарвиса", reason: POWERS },
  [CARD_RULE.webSite]: { kind: "новый сайт", reason: POWERS },
  [CARD_RULE.keyGrant]: { kind: "ключ", reason: POWERS },
  [CARD_RULE.keyRevoke]: { kind: "ключ", reason: POWERS },
  [CARD_RULE.continueWorker]: { kind: "продолжение исполнителя", reason: POWERS },
  [CARD_RULE.alarm]: { kind: "будильник ведущего", reason: POWERS },
  [CARD_RULE.jarvisEdit]: { kind: "правка файла", reason: CARD_RULE.jarvisEdit },
  [CARD_RULE.mode]: { kind: null, reason: CARD_RULE.mode },
  [CARD_RULE.mcp]: { kind: null, reason: CARD_RULE.mode },
  [CARD_RULE.readOutside]: { kind: "чтение вне проекта", reason: CARD_RULE.readOutside },
};

/** Программы, которые можно назвать в виде действия «команда: …». Остальные — «команда: другая». */
const PROGRAMS = new Set(
  ("git npm npx pnpm yarn bun deno node tsc vite python py pip uv cargo go dotnet docker gh curl wget ffmpeg winget choco " +
    "rm mv cp mkdir chmod kill taskkill powershell pwsh bash sh cmd start-process stop-process remove-item copy-item move-item " +
    "set-content new-item invoke-webrequest invoke-restmethod netlify vercel wrangler firebase supabase playwright agy claude codex").split(" "),
);

/** Программа команды для вида действия: первая простая команда после cd, только из словаря PROGRAMS. */
function program(command: string): string {
  for (const seg of command.split(/&&|\|\||[;|\n]/)) {
    const word = seg.trim().split(/\s+/)[0]?.replace(/\.exe$/i, "").toLowerCase() ?? "";
    if (!word || word === "cd" || word === "set-location") continue;
    return PROGRAMS.has(word) ? word : "другая";
  }
  return "другая";
}

/** Вид действия по инструменту, когда правило его не называет (режим запуска спросил, правка Джарвиса). */
function kindByTool(tool: string, detail: string): string {
  if (tool === "Bash" || tool === "PowerShell") return `команда: ${program(detail)}`;
  if (tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") return "правка файла";
  if (tool === "Read" || tool === "Glob" || tool === "Grep") return "чтение файла";
  if (tool === "WebFetch") return "страница (WebFetch)";
  if (tool === "WebSearch") return "поиск в интернете";
  if (tool === "Agent" || tool === "Task") return "субагент";
  if (tool.startsWith("mcp__")) return "инструмент MCP";
  return "прочее";
}

/** Вид действия у карточки браузера — по началу заголовка, который кладёт core/browser.ts. */
function browserKind(title: string): string {
  if (title.startsWith("Браузер: отправить")) return "загрузка файлов на сайт";
  if (title.startsWith("Браузер: открыть сайт")) return "новый сайт";
  if (title.startsWith("Браузер: действие на сайте")) return "действие на новом сайте";
  return "браузер, прочее";
}

/** Имя правила у записи без поля rule (до 2026-11-30): по заголовку карточки и виду запуска. Это оценка. */
export function ruleFromTitle(title: string, runKind: string): string {
  // Известные начала — раньше разделителя: в названии исполнителя, ключа или сайта может стоять « · »
  if (title.startsWith("Браузер:")) return title.startsWith("Браузер: отправить") ? UPLOAD_RULE : /^Браузер: (открыть сайт|действие на сайте)/.test(title) ? OLD_SITE : OLD_BROWSER;
  if (title === "Поднять автономность Джарвиса") return CARD_RULE.raise;
  if (title.startsWith("Открыть сайт ")) return CARD_RULE.webSite;
  if (title.startsWith("Выдать ключ ")) return CARD_RULE.keyGrant;
  if (title.startsWith("Отозвать ключ ")) return CARD_RULE.keyRevoke;
  if (title.startsWith("Продолжить исполнителя")) return CARD_RULE.continueWorker;
  const at = title.lastIndexOf(" · ");
  if (at !== -1) return title.slice(at + 3);
  return runKind === "jarvis" ? CARD_RULE.jarvisEdit : CARD_RULE.mode;
}

/** Вид действия и причина по имени правила. Несколько причин жёсткого списка — виды через « + », причина первой. */
export function classify(rule: string, tool: string, title: string, detail: string): { kind: string; reason: string } {
  // Object.hasOwn: имя из прототипа («constructor», «toString») — не правило, а «прочее»
  const parts = rule.split(", ").map((r) => (Object.hasOwn(RULES, r) ? RULES[r] : undefined));
  if (!parts.length || parts.some((p) => !p)) return { kind: "прочее", reason: "прочее" };
  const kinds = parts.map((p) => p!.kind ?? (p!.reason === BROWSER ? browserKind(title) : kindByTool(tool, detail)));
  return { kind: [...new Set(kinds)].join(" + "), reason: parts[0]!.reason };
}

type State = "open" | "allowed" | "denied" | "expired";

/** Одна карточка для подсчёта: без заголовка и текста команды. */
export interface CardRow {
  run: string;
  project: string;
  t: number;
  state: State;
  kind: string;
  reason: string;
  /** Имя правила записано политикой (новые записи), а не восстановлено по заголовку. */
  exact: boolean;
  /** Ожидание клика, мс; null — не ответил или не из чего оценить. */
  wait: number | null;
  waitExact: boolean;
  forRun: boolean;
}

/** Проект для сводки: имя без «doc:» и без пути. */
function projectName(view: { kind?: unknown; projectId?: unknown }): string {
  if (typeof view.projectId !== "string" || !view.projectId) return view.kind === "jarvis" ? "Джарвис (панель)" : "без проекта";
  return view.projectId.replace(/^doc:/, "").split(/[\\/]/).filter(Boolean).at(-1) ?? "без проекта";
}

const STATES = new Set(["open", "allowed", "denied", "expired"]);
/** Заметка ядра о клике «до конца запуска» (decide в core/runner.ts): «Деплой через … разрешён», «Загрузка файлов … разрешена». */
const CLICK_NOTE = /разреш[её]н[аоы]? до конца этого запуска/;

/** Карточки одного журнала запуска. Неизвестные записи ленты пропускаются. */
export function cardRows(journal: unknown): CardRow[] {
  const j = journal as { view?: Record<string, unknown>; items?: unknown };
  const view = j?.view ?? {};
  const items = Array.isArray(j?.items) ? (j.items as Record<string, unknown>[]) : [];
  const runKind = String(view.kind ?? "worker");
  const project = projectName(view);
  const run = String(view.id ?? "");
  const out: CardRow[] = [];
  items.forEach((it, i) => {
    if (!it || it.k !== "permission" || typeof it.t !== "number" || !STATES.has(String(it.state))) return;
    const t = it.t;
    const state = it.state as State;
    const title = String(it.title ?? "");
    const exact = typeof it.rule === "string";
    const { kind, reason } = classify(exact ? (it.rule as string) : ruleFromTitle(title, runKind), String(it.tool ?? ""), title, String(it.detail ?? ""));
    const answered = state === "allowed" || state === "denied";
    let wait: number | null = null;
    let waitExact = false;
    if (answered && typeof it.answeredAt === "number") {
      wait = Math.max(0, it.answeredAt - t);
      waitExact = true;
    } else if (answered) {
      // Оценка сверху: следующая запись ленты после клика — заметка о разрешении, ответ модели или её следующий вызов.
      // Другие карточки, вопросы и планы пропускаются: при нескольких открытых карточках они кладутся до клика.
      // Запись вызова этого же инструмента ядро кладёт до карточки; если она оказалась после (в пределах пары секунд), это не клик.
      const own = (x: Record<string, unknown>) => x.k === "tool" && x.name === it.tool && (x.t as number) - t < 2e3;
      const next = items.slice(i + 1).find((x) => x && typeof x.t === "number" && x.t >= t && x.k !== "permission" && x.k !== "ask" && x.k !== "plan" && !own(x));
      if (next) wait = (next.t as number) - t;
    }
    let forRun = it.forRun === true;
    if (!exact && state === "allowed" && Array.isArray(it.runGrant) && it.runGrant.length) {
      // Старая запись: клик «до конца запуска» оставляет заметку сразу после себя, до следующей такой же карточки
      for (const x of items.slice(i + 1)) {
        if (x?.k === "permission" && Array.isArray(x.runGrant)) break;
        if (x?.k === "note" && CLICK_NOTE.test(String(x.text ?? ""))) {
          forRun = true;
          break;
        }
      }
    }
    out.push({ run, project, t, state, kind, reason, exact, wait, waitExact, forRun });
  });
  return out;
}

/** Все журналы папки запусков и подпапки разговоров помощников (journalDirs). Битый, оборванный или чужой файл не роняет подсчёт: он в unread. */
export function loadRows(dir: string): { files: number; unread: number; rows: CardRow[] } {
  const [main, leads] = journalDirs(dir) as [string, string];
  const dirs = [main, ...(fs.existsSync(leads) && fs.statSync(leads).isDirectory() ? [leads] : [])];
  const files = dirs.flatMap((d) => fs.readdirSync(d).filter((n) => n.endsWith(".json")).map((n) => path.join(d, n)));
  let unread = 0;
  const rows: CardRow[] = [];
  for (const file of files) {
    try {
      const j = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!j || typeof j !== "object" || !Array.isArray(j.items)) throw new Error("не журнал запуска");
      rows.push(...cardRows(j));
    } catch {
      unread++;
    }
  }
  return { files: files.length, unread, rows };
}

// ---------- сводка ----------

const minutes = (ms: number) => ms / 60e3;
function dur(ms: number): string {
  if (ms < 60e3) return `${Math.round(ms / 1e3)} с`;
  if (ms < 3600e3) return `${Math.round(minutes(ms))} мин`;
  const h = Math.floor(ms / 3600e3);
  return `${h} ч ${String(Math.round((ms - h * 3600e3) / 60e3)).padStart(2, "0")} мин`;
}
const hours = (ms: number) => `${(ms / 3600e3).toFixed(1).replace(".", ",")} ч`;
const day = (t: number) => new Date(t).toLocaleDateString("sv");
function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const COL = 34;
const cell = (n: number, w = 6) => String(n).padStart(w);
const row = (label: string, all: number, week: number, extra = "") => `  ${label.length > COL ? label.slice(0, COL - 1) + "…" : label.padEnd(COL)}${cell(all)}${cell(week)}${extra}`;

/** Разбивка по полю: показано за всё время и за 7 дней, отклонено. Длинный хвост сворачивается в одну строку. */
function breakdown(rows: CardRow[], since: number, key: (r: CardRow) => string, limit: number): string[] {
  const groups = new Map<string, CardRow[]>();
  for (const r of rows) groups.set(key(r), [...(groups.get(key(r)) ?? []), r]);
  const sorted = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
  const line = (label: string, rs: CardRow[]) => {
    const week = rs.filter((r) => r.t >= since);
    const den = rs.filter((r) => r.state === "denied").length;
    const denW = week.filter((r) => r.state === "denied").length;
    return row(label, rs.length, week.length, den ? `   откл ${den}/${denW}` : "");
  };
  const out = sorted.slice(0, limit).map(([k, rs]) => line(k, rs));
  const tail = sorted.slice(limit);
  if (tail.length) out.push(line(`остальное (${tail.length} видов)`, tail.flatMap(([, rs]) => rs)));
  return out;
}

/** Ожидание за период: только разрешённые и отклонённые карточки, у которых есть из чего посчитать. */
function waits(rows: CardRow[], label: string): string {
  const answered = rows.filter((r) => r.state === "allowed" || r.state === "denied");
  const ws = answered.map((r) => r.wait).filter((w): w is number => w !== null);
  if (!ws.length) return `  ${label}: ответов нет`;
  const sum = ws.reduce((a, b) => a + b, 0);
  const lost = answered.length - ws.length;
  return `  ${label}: медиана ${dur(median(ws))} · дольше 10 мин: ${ws.filter((w) => w > 600e3).length} · дольше часа: ${ws.filter((w) => w > 3600e3).length} · простой ${hours(sum)} (ответов ${ws.length}${lost ? `, без оценки ${lost}` : ""})`;
}

/** Повторы: сколько карточек сверх первой того же вида в группе (запуск или проект и день). */
function repeats(rows: CardRow[], group: (r: CardRow) => string): { total: number; top: string } {
  const counts = new Map<string, number>();
  const byKind = new Map<string, number>();
  for (const r of rows) {
    const g = `${group(r)}\u0000${r.kind}`;
    const n = (counts.get(g) ?? 0) + 1;
    counts.set(g, n);
    if (n > 1) byKind.set(r.kind, (byKind.get(r.kind) ?? 0) + 1);
  }
  const total = [...byKind.values()].reduce((a, b) => a + b, 0);
  const top = [...byKind.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5).map(([k, n]) => `${k} ${n}`).join(", ");
  return { total, top };
}

/** Сводка для консоли: один-два экрана. now задаёт окно «7 дней». */
export function summarize(data: { files: number; unread: number; rows: CardRow[] }, now: number): string {
  const { rows } = data;
  const since = now - 7 * DAY;
  const week = rows.filter((r) => r.t >= since);
  const count = (rs: CardRow[], f: (r: CardRow) => boolean) => rs.filter(f).length;
  const guessed = count(rows, (r) => !r.exact);
  const L: string[] = [];
  L.push(`Карточки «Разрешить» · журналов ${data.files}, не прочитано ${data.unread} · карточек ${rows.length}`);
  if (!rows.length) return L.join("\n");
  const first = Math.min(...rows.map((r) => r.t));
  L.push(`Период: с ${day(first)} по ${day(now)}. «≈» — оценка: у ${guessed} из ${rows.length} записей нет имени правила и времени клика (записи до 2026-11-30).`);
  L.push("");
  L.push(`  ${"".padEnd(COL)}${"всё".padStart(6)}${"7 дн".padStart(6)}`);
  L.push(row("показано", rows.length, week.length));
  L.push(row("разрешено", count(rows, (r) => r.state === "allowed"), count(week, (r) => r.state === "allowed")));
  L.push(row("  из них до конца запуска" + (guessed ? " ≈" : ""), count(rows, (r) => r.forRun), count(week, (r) => r.forRun)));
  L.push(row("отклонено", count(rows, (r) => r.state === "denied"), count(week, (r) => r.state === "denied")));
  L.push(row("без ответа: истекли", count(rows, (r) => r.state === "expired"), count(week, (r) => r.state === "expired")));
  L.push(row("без ответа: ещё открыты", count(rows, (r) => r.state === "open"), count(week, (r) => r.state === "open")));
  L.push("");
  L.push("Вид действия (всё · 7 дн · отклонено всё/7 дн)");
  L.push(...breakdown(rows, since, (r) => r.kind, 14));
  L.push("");
  L.push(`Причина карточки${guessed ? ` (≈ у ${guessed}: восстановлена по заголовку)` : ""}`);
  L.push(...breakdown(rows, since, (r) => r.reason, 10));
  L.push("");
  const estimated = count(rows, (r) => r.wait !== null && !r.waitExact);
  L.push(`Ожидание клика${estimated ? ` (≈ у ${estimated}: до следующей записи в ленте, оценка сверху — в неё входит работа самой команды)` : ""}`);
  L.push(waits(rows, "всё время"));
  L.push(waits(week, "7 дней"));
  const longest = rows.filter((r) => r.wait !== null).sort((a, b) => b.wait! - a.wait!).slice(0, 10);
  if (longest.length) {
    L.push("  Самые долгие:");
    longest.forEach((r, i) => L.push(`  ${String(i + 1).padStart(3)}. ${(r.waitExact ? "" : "≈") + dur(r.wait!)} · ${r.project} · ${r.kind} · ${r.state === "denied" ? "отклонено" : "разрешено"} · ${day(r.t)}`));
  }
  L.push("");
  L.push("Повторы (карточки сверх первой того же вида)");
  for (const [label, rs] of [["всё время", rows], ["7 дней", week]] as const) {
    const inRun = repeats(rs, (r) => r.run);
    const inDay = repeats(rs, (r) => `${r.project}\u0000${day(r.t)}`);
    L.push(`  ${label}: в том же запуске ${inRun.total}${inRun.top ? ` (${inRun.top})` : ""}`);
    L.push(`  ${" ".repeat(label.length)}  в проекте за день ${inDay.total}${inDay.top ? ` (${inDay.top})` : ""}`);
  }
  L.push("");
  L.push("Проекты (всё · 7 дн · отклонено всё/7 дн)");
  L.push(...breakdown(rows, since, (r) => r.project, 12));
  return L.join("\n");
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2] ? path.resolve(process.argv[2]) : RUNS_DIR;
  if (!fs.existsSync(dir)) {
    console.error(`Нет папки журналов запусков: ${dir}`);
    process.exit(1);
  }
  console.log(summarize(loadRows(dir), Date.now()));
}
