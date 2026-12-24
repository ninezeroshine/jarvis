// Сборщик памяти Джарвиса: страница на проект в agent/projects/ и маленький индекс agent/INDEX.md.
// Детерминированная часть памяти — код, а не модель: PROJECT.md, auto memory Claude Code, git и
// индекс истории. Модель пишет только в раздел «Заметки Джарвиса», который сборщик не трогает (его слои
// и уборка — core/memory.ts).
// Запуск: node app/core/pages.ts  (из папки Jarvis) — обычно в начале разговора с Джарвисом.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { HistoryIndex, sessionTitle, type SessionRecord } from "./history.ts";
import { writeAtomic } from "./files.ts";
import { NOTES_TEMPLATE, foreignIndex } from "./memory.ts";
import { buildProjects, isTracked, readCommits, worktreeMain, type Project } from "./projects.ts";
import { placeAway, setPlaces } from "./folders.ts";
import { paths } from "./paths.ts";
import { maskVault, redact } from "./redact.ts";
import { loadSettings } from "./schedule.ts";
import { parse, visible, type TaskLine } from "./tasks.ts";

export const AUTO_START = "<!-- jarvis:auto — этот блок пересобирает app/core/pages.ts; правки внутри пропадут -->";
const AUTO_END = "<!-- /jarvis:auto -->";
/** Заметки новой страницы — три пустых слоя (core/memory.ts): правила записи — в agent/CLAUDE.md. */
const NOTES_DEFAULT = NOTES_TEMPLATE;
const DAY = 86400e3;

const pad = (n: number) => String(n).padStart(2, "0");
export const date = (t: number) => {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).replace(/\s+\S*$/, "") + "…" : s);
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

function memoryLines(dir: string): string[] {
  const file = path.join(paths.projects, dir.replace(/[^a-zA-Z0-9]/g, "-"), "memory", "MEMORY.md");
  try {
    return fs
      .readFileSync(file, "utf8")
      .split(/\r?\n/)
      .filter((l) => /^\s*-\s/.test(l))
      .map((l) => oneLine(l.replace(/^\s*-\s*/, "").replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")))
      .slice(0, 25);
  } catch {
    return [];
  }
}

export function renderAuto(p: Project, sessions: SessionRecord[]): string {
  const L: string[] = [AUTO_START];
  const commit = p.path ? readCommits(p.path, 1)[0] : undefined;
  L.push(`- Папка: \`${p.path ?? "—"}\``);
  L.push(`- Карта: ${p.hasProjectMd ? `PROJECT.md${p.stage ? `, этап ${p.stage[0]} из ${p.stage[1]}` : ""}` : "нет PROJECT.md"}${p.hasClaudeMd ? " · CLAUDE.md есть" : ""}`);
  if (p.brief) {
    const b = p.brief;
    L.push(`- Коротко${b.source === "jarvis" ? " (написал Джарвис, в PROJECT.md блока нет)" : ""}: сейчас — ${redact(b.now ?? "—")}; дальше — ${redact(b.next ?? "—")}; от владельца — ${redact(b.you ?? "—")}`);
  }
  // Блок меняется только по делу: счётчики ответов и сессий, спарклайн недель, последний промпт и итог сессии росли на
  // каждой сборке (раз в 30 с, пока в проекте идут сессии), и правка заметок ведущим получала отказ «файл изменён»
  // по 2–4 раза за ход. Эти числа есть в project_facts и истории сессий.
  if (p.stale) L.push("- Карта отстала: PROJECT.md правили раньше последних сессий и коммитов (числа — в project_facts)");
  L.push(`- Последняя активность: ${p.lastAt ? date(p.lastAt) : "нет"}`); // абсолютная дата: файл не меняется каждый день без дела
  if (p.git) L.push(`- Git: ветка \`${p.git.branch ?? "?"}\`${commit ? `, последний коммит ${date(commit.t)} — «${redact(clip(oneLine(commit.message), 100))}»` : ""}`);
  if (p.about) L.push("", "## Зачем", "", redact(p.about));
  if (p.where) L.push("", "## Где мы", "", redact(p.where));
  if (sessions.length) {
    L.push("", "## Последние сессии", "");
    for (const s of sessions.slice(0, 6)) L.push(`- ${s.lastAt ? date(s.lastAt) : "—"} · ${redact(clip(oneLine(sessionTitle(s).title), 90))}`);
  }
  const mem = p.path ? memoryLines(p.path) : [];
  if (mem.length) {
    L.push("", "## Что помнит Claude Code в этом проекте", "");
    for (const m of mem) L.push(`- ${redact(clip(m, 200))}`);
  }
  L.push(AUTO_END);
  return L.join("\n");
}

/**
 * Части страницы: текст над служебным блоком (lead), заметки ведущего после него и целы ли метки. Блок узнаётся по
 * паре меток. Метка конца пропала или испорчена — заметки начинаются с заголовка «## Заметки Джарвиса», а без него
 * заметками считается вся страница после названия: лишний повтор блока лучше тихой потери текста ведущего.
 */
export function pageParts(page: string): { lead: string; notes: string; whole: boolean } {
  const body = page.replace(/^# [^\r\n]*\r?\n/, "");
  const s = body.indexOf(AUTO_START);
  const e = body.indexOf(AUTO_END);
  const above = (to: number) => body.slice(0, to).trim();
  if (s !== -1 && e > s) return { lead: above(s), notes: body.slice(e + AUTO_END.length).replace(/^\s+/, ""), whole: true };
  // метка начала пропала: всё до метки конца — бывший блок (он есть в копии страницы)
  if (e !== -1) return { lead: "", notes: body.slice(e + AUTO_END.length).replace(/^\s+/, ""), whole: false };
  const h = body.search(/^## Заметки Джарвиса[ \t]*$/m);
  if (h !== -1) return { lead: s !== -1 ? above(s) : "", notes: body.slice(h), whole: false };
  return { lead: "", notes: body.replace(AUTO_START, "").replace(/^\s+/, ""), whole: false };
}

/**
 * Записать страницу: название, служебный блок, заметки ведущего. Сборщик никогда не стирает текст ведущего: при
 * испорченных метках заметки берутся по pageParts, полная копия прежней страницы ложится в archive/pages/, в журнал
 * ядра — предупреждение. Содержание не изменилось — файл не трогается вовсе.
 */
export function writePage(file: string, title: string, auto: string, archiveDir: string, now = Date.now()): "new" | "updated" | "same" {
  if (!fs.existsSync(file)) {
    writeAtomic(file, `# ${title}\n\n${auto}\n\n${NOTES_DEFAULT}`);
    return "new";
  }
  const before = fs.readFileSync(file, "utf8");
  const parts = pageParts(before);
  const next = `# ${title}\n\n${parts.lead ? `${parts.lead}\n\n` : ""}${auto}\n\n${parts.notes || NOTES_DEFAULT}`;
  if (next === before) return "same";
  if (!parts.whole) {
    // копия раньше записи: сбой записи страницы оставит текст в двух местах, а не ни в одном
    const dir = path.join(archiveDir, "pages");
    const d = new Date(now);
    const copy = path.join(dir, `${path.basename(file, ".md")}-${date(now)}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}.md`);
    writeAtomic(copy, maskVault(before)); // файл в agent/: значения хранилища закрыты, как везде там
    console.warn(`[pages] ${path.basename(file)}: метки служебного блока испорчены — заметки сохранены, копия страницы в ${path.relative(path.dirname(archiveDir), copy)}`);
  }
  writeAtomic(file, next);
  return "updated";
}

/** Сколько папка страницы должна пропадать, чтобы страница ушла в архив. */
const GONE_MS = 24 * 3600e3;
/** С какого времени ядро не видит папку страницы: папка → время первого промаха. */
const MISSING = new Map<string, number>();

/**
 * Страницы без проекта, чья папка стала рабочей копией git или исчезла дольше суток назад (снятые рабочие копии
 * Jarvis-wt-*): переносятся в archive/pages/ целиком, с заметками ведущего. Страница с живой обычной папкой остаётся,
 * даже без проекта сейчас: её вернёт первая сессия; папка, пропавшая на время (переименование, отключённый диск), —
 * тоже, пока не прошли сутки. Папка в отключённом месте (away) не считается пропавшей вовсе, сколько бы его ни было:
 * сутки идут, когда место вернулось, а папки в нём нет. keep — страницы нынешних проектов, они не переносятся; missing — с какого времени ядро
 * не видит папку (в памяти: после перезапуска счёт идёт заново, архив только откладывается). Возвращает, сколько
 * перенесено.
 */
export function archiveOrphans(pagesDir: string, archiveDir: string, keep: Set<string>, now = Date.now(), missing: Map<string, number> = MISSING, away = placeAway): number {
  let moved = 0;
  let names: string[] = [];
  try {
    names = fs.readdirSync(pagesDir).filter((n) => n.endsWith(".md"));
  } catch {
    return 0;
  }
  for (const name of names) {
    const file = path.join(pagesDir, name);
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    // Только страницы сборщика: со служебным блоком и папкой в нём
    const dir = text.includes(AUTO_START) ? text.match(/^- Папка: `([^`]+)`/m)?.[1] : undefined;
    if (!dir) continue;
    // Счёт снимается и у страниц из keep: иначе время первой пропажи дожило бы до следующей, и та ушла бы в архив сразу
    const there = fs.existsSync(dir), waits = !there && away(dir);
    if (there || waits) missing.delete(dir);
    if (keep.has(name) || waits || (there && !worktreeMain(dir))) continue;
    if (!there) {
      const since = missing.get(dir) ?? now;
      missing.set(dir, since);
      if (now - since < GONE_MS) continue;
    }
    const to = path.join(archiveDir, "pages");
    fs.mkdirSync(to, { recursive: true });
    const target = fs.existsSync(path.join(to, name)) ? path.join(to, `${path.basename(name, ".md")}-${date(now)}.md`) : path.join(to, name);
    try {
      fs.renameSync(file, target);
      missing.delete(dir);
      moved++;
    } catch (e) {
      console.warn(`[pages] ${name}: в архив не перенесена — ${(e as Error).name}`);
    }
  }
  return moved;
}

// ---------- Задачи: что зависло, считает код ----------

export function staleTasks(tasks: TaskLine[], today: string): string[] {
  const minus = (days: number) => date(Date.parse(today + "T12:00:00") - days * DAY);
  const out: string[] = [];
  for (const t of tasks) {
    if (t.done) continue;
    const name = clip(visible(t.text).replace(/\*\*/g, ""), 110);
    if (t.due && t.due < today) out.push(`срок прошёл (${t.due}): ${name}`);
    else if (/работе/i.test(t.section) && t.since && t.since < minus(30)) out.push(`больше 30 дней в работе: ${name}`);
    else if (/жду/i.test(t.section) && t.since && t.since < minus(7)) out.push(`ждём больше недели: ${name}`);
  }
  return out;
}

// ---------- Сборка ----------

/** Собрать страницы и индекс по готовому списку проектов. agent — папка памяти, подмена в проверках. */
export function buildPages(projects: Project[], records: ReadonlyMap<string, SessionRecord>, o: { agent?: string; now?: number; missing?: Map<string, number> } = {}): string {
  const t0 = performance.now();
  const now = o.now ?? Date.now();
  const agent = o.agent ?? paths.memory;
  const pages = path.join(agent, "projects");
  // Папку памяти сборщик не заводит: на месте перенесённой появилась бы новая, и следующий старт принял бы её за настоящую
  if (!fs.existsSync(agent)) return `Папки памяти ${agent} нет на месте: страницы и индекс не собраны.`;
  fs.mkdirSync(pages, { recursive: true });

  const byProject = (p: Project) =>
    p.sessionIds.map((id) => records.get(id)).filter((r): r is SessionRecord => !!r).sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));

  // Страница нужна проекту с картой, памятью или хотя бы одной сессией. Папка пропала — новой страницы нет, а
  // прежнюю сборщик больше не трогает: через сутки её уберёт в архив archiveOrphans.
  const fileOf = (p: Project) => path.join(pages, `${p.slug}.md`);
  const known = projects.filter(isTracked);
  const present = new Set(known.filter((p) => p.path && fs.existsSync(p.path)));
  const stats = { new: 0, updated: 0, same: 0 };
  for (const p of present) stats[writePage(fileOf(p), p.name, renderAuto(p, byProject(p)), path.join(agent, "archive"), now)]++;
  const moved = archiveOrphans(pages, path.join(agent, "archive"), new Set([...present].map((p) => `${p.slug}.md`)), now, o.missing);
  const tracked = known.filter((p) => present.has(p) || fs.existsSync(fileOf(p)));

  // Индекс — внедряемый слой: маленький, читается в начале каждого разговора.
  const today = date(now);
  const live = tracked.filter((p) => p.status !== "archived");
  const archived = tracked.filter((p) => p.status === "archived");
  const active = live.filter((p) => p.status === "pinned" || (p.lastAt && now - p.lastAt < 7 * DAY));
  const openStage = live.filter((p) => p.status !== "paused" && p.stage && p.stage[0] < p.stage[1] && p.lastAt && now - p.lastAt >= 14 * DAY);
  const staleMaps = live.filter((p) => p.status !== "paused" && p.stale && p.lastAt && now - p.lastAt < 30 * DAY);
  const tasksFile = path.join(agent, "TASKS.md");
  const stale = fs.existsSync(tasksFile) ? staleTasks(parse(fs.readFileSync(tasksFile, "utf8")), today) : [];
  const link = (p: Project) => `[${p.name}](projects/${p.slug}.md)`;
  const I: string[] = [
    "# Индекс проектов",
    "",
    "Собирает ядро (`app/core/pages.ts`) при изменениях в проектах. Не править руками; даты абсолютные, чтобы файл менялся только по делу.",
    `Живых проектов со страницей: ${live.length}${archived.length ? `, в архиве: ${archived.length}` : ""}, ключевых/активных: ${active.length}, сессий в истории: ${records.size}.`,
    "",
    "## Ключевые и активные за неделю",
    "",
    ...(active.length
      ? active.map((p) => `- ${p.status === "pinned" ? "★ " : ""}${link(p)}${p.status === "paused" ? " · на паузе" : ""}${p.stage ? ` · этап ${p.stage[0]}/${p.stage[1]}` : ""}${p.lastAt ? ` · ${date(p.lastAt)}` : ""} — ${redact(clip(oneLine(p.brief?.now ?? p.where ?? p.about ?? "карты нет"), 120))}${p.brief?.you && !/^ничего/i.test(p.brief.you) ? ` · **от владельца:** ${redact(clip(p.brief.you, 80))}` : ""}`)
      : ["- Нет."]),
    "",
    "## Зависло",
    "",
    ...(stale.length || openStage.length || staleMaps.length
      ? [
          ...stale.map((s) => `- Задача: ${s}`),
          ...openStage.map((p) => `- ${link(p)}: этап ${p.stage![0]} из ${p.stage![1]} не закрыт, тишина с ${date(p.lastAt!)}`),
          // Отставшие карты — одной строкой: по строке на проект они вытесняли из «Зависло» настоящие зависшие задачи
          ...(staleMaps.length ? [`- Карта отстала (сессий и коммитов после правки PROJECT.md): ${staleMaps.map((p) => `${link(p)} ${p.stale!.sessions}+${p.stale!.commits}`).join(", ")}`] : []),
        ]
      : ["- Ничего."]),
    "",
    "## Остальные живые проекты",
    "",
    live
      .filter((p) => !active.includes(p))
      .map((p) => `${link(p)}${p.status === "paused" ? " (пауза)" : p.lastAt ? ` (${date(p.lastAt)})` : ""}`)
      .join(" · ") || "Нет.",
    "",
    ...(archived.length ? ["## Архив", "", `Скрыто проектов: ${archived.length} (${archived.map((p) => p.name).join(", ")}).`, ""] : []),
  ];
  // Пишем, только если содержание изменилось: ядро пересобирает часто, git не должен шуметь.
  const nextIndex = I.join("\n");
  const indexFile = path.join(agent, "INDEX.md");
  let prevIndex = "";
  try {
    prevIndex = fs.readFileSync(indexFile, "utf8");
  } catch {
    // индекса ещё нет
  }
  const foreign = foreignIndex(agent);
  if (!foreign && nextIndex !== prevIndex) writeAtomic(indexFile, nextIndex);

  return (
    `Страницы: ${tracked.length} (новых ${stats.new}, обновлено ${stats.updated}, без изменений ${stats.same}). ` +
    `Активных за неделю: ${active.length}, зависло: ${stale.length + openStage.length}.${moved ? ` В архив: ${moved}.` : ""}${foreign ? " INDEX.md в папке памяти собрало не ядро: файл не тронут, индекса проектов нет." : ""} ${Math.round(performance.now() - t0)} мс.`
  );
}

// Запуск только как скрипт: проверки в check.ts импортируют функции отсюда без сборки.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const index = new HistoryIndex();
  await index.load();
  await index.scan(); // кэш ядра в %LOCALAPPDATA%; сохраняет его только ядро
  const settings = loadSettings();
  setPlaces(settings);
  console.log(buildPages(await buildProjects(index.records.values(), {}, settings.projectStatus), index.records));
}
