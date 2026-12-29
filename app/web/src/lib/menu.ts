// Меню элемента по правой кнопке: что открыто и где, объявления пунктов по виду элемента и чистые правила
// (родное или своё меню, место у края окна, второе нажатие у опасного пункта). Без DOM и без router/control/store:
// всё, что пункт делает, приходит снаружи в MenuEnv — поэтому состав меню проверяется в core/check.ts.
// Разметка и клавиатура — ui/ContextMenu.tsx. Новый вид элемента — одна функция в MENUS.
import { useSyncExternalStore } from "react";
import type { DiskFile } from "../../../core/view-rules.ts";
import type { ProjectStatus, ProjectSummary, RunItem, RunView, SeenOrigin, StepDetail } from "./types.ts";
import { quoteText, tooLong } from "./selection.ts";
import { SENIOR, leadHref, leadOf } from "./derive.ts";

export { quoteText };

/** Значок пункта ключом: сам значок выбирает ui/ContextMenu.tsx. */
export type IconKey =
  | "open" | "newtab" | "copy" | "link" | "folder" | "stop" | "pause" | "message" | "survey" | "decision" | "history"
  | "project" | "quote" | "reuse" | "task" | "ask" | "preview" | "image" | "session" | "play" | "pinned" | "active" | "paused" | "archived"
  | "output" | "goto" | "explorer" | "section" | "download" | "share";

export interface MenuItem {
  kind: "item";
  id: string;
  label: string;
  icon: IconKey;
  /** Клавиша, которая делает то же самое вне меню. */
  key?: string;
  /** Тихая строка под пунктом: что будет. */
  note?: string;
  /** Тихая подпись справа в той же строке (когда была сессия). */
  side?: string;
  /** Опасный пункт: первое нажатие показывает этот текст, срабатывает второе. */
  confirm?: string;
  danger?: boolean;
  /** Пункт группы с отметкой (статус проекта). */
  checked?: boolean;
  /** Пункт копирования: меню само покажет «Скопировано». */
  copy?: string;
  run?: () => unknown;
}
export type MenuEntry = MenuItem | { kind: "sep" } | { kind: "group"; label: string };

type ToolItem = Extract<RunItem, { k: "tool" }>;

export interface ToolSubject {
  t: ToolItem;
  runId: string;
  /** Подпись шага, как в ленте («команда», «читаю»). */
  label: string;
  sessionId: string | null;
  open: boolean;
  toggle?: () => void;
  showImage?: () => void;
  /** Открыть полный вывод шага в окне подробного вида. */
  showOutput?: () => void;
}
export interface MessageSubject {
  k: "user" | "text";
  id: string;
  runId: string;
  text: string;
  reuse?: () => void;
  /** Реплика агента в истории: начать от неё новую ветку разговора. */
  branch?: () => void;
  rewind?: () => void;
}
export interface FileSubject extends DiskFile {
  /** Откуда на него смотрят (lib/files.ts). */
  scope: string;
  /** Каким его показал агент. */
  was?: Pick<DiskFile, "size" | "mtime">;
  /** Почему файл не открыть, словами ядра: остаются только «Открыть» с этим же ответом и путь. */
  miss?: string;
  /** Открыть так же, как по нажатию: вместе с соседями. */
  open?: () => void;
}
export interface Subjects {
  tool: ToolSubject;
  run: RunView;
  project: ProjectSummary;
  message: MessageSubject;
  file: FileSubject;
}
export type MenuKind = keyof Subjects;

/** Всё, что пункты делают и знают вне меню. Собирает ui/ContextMenu.tsx из lib/control.ts и роутера. */
export interface MenuEnv {
  /** Текущий адрес панели (location.hash). */
  here: string;
  go(href: string): void;
  newTab(href: string): void;
  /** Полный адрес для копирования. */
  url(href: string): string;
  projectName(id: string | null): string;
  stop(id: string): unknown;
  interrupt(id: string): unknown;
  /** Открыть страницу запуска с курсором в поле сообщения. */
  writeTo(id: string): void;
  /** Открыть разговор ведущего (без id — Джарвиса) там, где он есть на этой странице. */
  openJarvis(lead?: string): void;
  /** Реплика владельца ведущему (тратит лимит, как сообщение из поля); без id — тому, чья вкладка открыта последней. */
  ask(text: string, lead?: string): unknown;
  /** Ведущий, чья вкладка открыта последней: ему уходит «Спросить…» с карточки проекта. Нет — Джарвис. */
  activeLead?: string;
  /** Имя ведущего по id. */
  leadName?: (id: string) => string;
  /** Открыт ли ведущий (есть во вкладках). Нет функции — открыт. Закрытому «Спросить…» не предлагается. */
  leadOpen?: (id: string) => boolean;
  /** Чей запуск: id ведущего. Нет функции или запуска — Джарвис. */
  runLead?: (runId: string) => string | null;
  setStatus(id: string, s: ProjectStatus): unknown;
  newSession(projectId: string): void;
  /** Задача в раздел «Жду» — её показывает блок «От тебя». */
  addWaiting(text: string): unknown;
  /** Последние сессии проекта. */
  sessions(projectId: string): { id: string; title: string; when: string }[];
  /** Последний ответ агента в ленте запуска; undefined — лента ещё грузится. */
  reply(runId: string): string | null | undefined;
  /** Вставить цитату в поле ответа этой ленты; нет поля на экране — нет функции. */
  quote?: (runId: string) => ((text: string) => void) | undefined;
  /** Полный шаг из транскрипта (меню грузит его, когда открыто на шаге); undefined — грузится, null — ядро не ответило. */
  step?: (runId: string, stepId: string) => StepDetail | null | undefined;
  /** Вид запуска: у разговора Джарвиса своей страницы со ссылкой на шаг нет. */
  runKind?: (runId: string) => RunView["kind"] | null;
  /** Папка проекта в Проводнике (ядро само находит папку по id). */
  openFolder?: (projectId: string) => unknown;
  /** Действия с файлом. Нет share — система такой файл не примет, нет reveal — панель открыта издалека. */
  file?: (f: FileSubject) => { open: () => unknown; save: () => unknown; share?: () => unknown; reveal?: () => unknown };
}

const item = (id: string, label: string, icon: IconKey, extra: Partial<MenuItem> = {}): MenuItem => ({ kind: "item", id, label, icon, ...extra });
const SEP: MenuEntry = { kind: "sep" };

/** Склеить группы пунктов: пустые выпадают, между непустыми — разделитель. */
export function groups(...gs: (MenuEntry | false | "" | null | undefined)[][]): MenuEntry[] {
  const out: MenuEntry[] = [];
  for (const g of gs) {
    const list = g.filter((x): x is MenuEntry => !!x);
    if (!list.some((x) => x.kind === "item")) continue;
    if (out.length) out.push(SEP);
    out.push(...list);
  }
  return out;
}

/** Текст задачи из сообщения: первая фраза одной строкой, не длиннее 120 знаков. */
export function taskText(text: string): string {
  const flat = text.replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
  const first = /^(.+?[.!?…])(\s|$)/.exec(flat)?.[1] ?? flat;
  return first.length > 120 ? `${first.slice(0, 119).trimEnd()}…` : first;
}

// Адреса — как у href в lib/router.ts (тот модуль слушает окно и в проверки ядра не грузится)
const runHref = (id: string, at?: string) => `#/r/${id}${at ? `?at=${encodeURIComponent(at)}` : ""}`;
/** Кому уйдёт «Спросить…»: винительный и дательный падеж. Имя помощника не склоняем — склоняется слово «помощник». */
function askWho(lead: string, env: MenuEnv): { acc: string; dat: string } {
  if (lead === SENIOR) return { acc: "Джарвиса", dat: "Джарвису" };
  const name = env.leadName?.(lead) ?? "";
  return { acc: `помощника ${name}`.trim(), dat: `помощнику ${name}`.trim() };
}
const projectHref = (id: string, to?: string) => `#/p/${encodeURIComponent(id)}${to ? `?to=${to}` : ""}`;
/** Папку проекта открывает Проводник только у проекта из Documents: такие id начинаются с «doc:» (core/projects.ts). */
const docProject = (id: string | null | undefined): id is string => !!id && id.startsWith("doc:");

/** Полный вывод для буфера: целиком или начало и конец с пометкой о вырезанной середине. */
export function outputText(d: StepDetail): string {
  if (d.outputTail === undefined) return d.output ?? "";
  const gap = d.total !== undefined && d.total > 0 ? d.total - (d.output?.length ?? 0) - d.outputTail.length : null;
  return `${d.output ?? ""}\n\n… середина вырезана${gap ? `: ${gap} знаков` : ""} …\n\n${d.outputTail}`;
}
const sessionHref = (id: string) => `#/s/${id}`;
/** Обрезка цели шага в ядре (`toolTarget`, core/policy.ts): строка такой длины могла быть длиннее. */
export const TARGET_CUT = 160;
/** Предел вывода шага в ленте (`resultPreview`, core/runner.ts). */
export const PREVIEW_CUT = 1200;

const STATUS: { value: ProjectStatus; label: string; icon: IconKey }[] = [
  { value: "pinned", label: "Ключевой", icon: "pinned" },
  { value: "active", label: "В работе", icon: "active" },
  { value: "paused", label: "На паузе", icon: "paused" },
  { value: "archived", label: "В архиве", icon: "archived" },
];

export const MENUS: { [K in MenuKind]: (s: Subjects[K], env: MenuEnv) => MenuEntry[] } = {
  /** Строка шага агента в ленте. */
  tool(s, env) {
    const { t } = s;
    const shell = t.name === "Bash" || t.name === "PowerShell";
    const whole = t.target.length > 0 && t.target.length < TARGET_CUT;
    const origin: SeenOrigin | undefined = t.origin;
    const quote = env.quote?.(s.runId);
    const step = [s.label, t.target].filter(Boolean).join(" · ");
    // Полный шаг из транскрипта: команда, путь и вывод — как их видел агент. Пока грузится — пункт без действия со словами.
    const full = env.step?.(s.runId, t.id);
    const loading = full === undefined && !!env.step;
    const got = full && full.state !== "gone" ? full : null;
    const fullCopy = (id: string, label: string, icon: IconKey, value: string | undefined, fallback?: { text: string; note: string }) =>
      value
        ? item(id, label, icon, { copy: value })
        : loading
          ? item(id, label, icon, { note: "загружаю целиком…" })
          : fallback && item(id, label, icon, { copy: fallback.text, note: fallback.note });
    // Место шага: у исполнителя — его страница, у ведущего — вкладка его разговора на главной (из боковой панели туда и ведёт)
    const kind = env.runKind?.(s.runId);
    const lead = env.runLead?.(s.runId) ?? SENIOR;
    const page = kind === "worker" || kind === "jarvis";
    const stepHref = kind === "jarvis" ? leadHref(lead, t.id) : runHref(s.runId, t.id);
    const here = env.here.split("?")[0]!;
    const onRunPage = kind === "jarvis" ? (lead === SENIOR ? here === "#/" || here === "" || here === "#" : here === leadHref(lead)) : here === runHref(s.runId);
    return groups(
      [
        t.preview && s.toggle && item("preview", s.open ? "Свернуть вывод" : "Показать вывод", "preview", { run: s.toggle }),
        s.showOutput && t.status !== "run" && item("output", "Весь вывод", "output", { note: "текстом, с поиском и копированием", run: s.showOutput }),
        !!t.images?.length && s.showImage && item("image", t.images.length > 1 ? `Открыть картинку · ${t.images.length}` : "Открыть картинку", "image", { run: s.showImage }),
      ],
      [
        shell && fullCopy("copy-cmd", "Скопировать команду", "copy", full?.command, whole ? { text: t.target, note: "как в ленте: пробелы схлопнуты" } : undefined),
        // Путь — только когда инструмент работал с файлом: полный из транскрипта, иначе источник картинки
        (full?.path || origin?.kind === "file" || (loading && !shell && /^(Read|Write|Edit|MultiEdit|NotebookEdit)$/.test(t.name))) &&
          fullCopy("copy-path", "Скопировать путь", "copy", full?.path, origin?.kind === "file" ? { text: origin.text, note: "из источника картинки" } : undefined),
        origin?.kind === "browser" && item("copy-url", "Скопировать адрес страницы", "link", { copy: origin.text }),
        !origin && t.name === "WebFetch" && fullCopy("copy-url", "Скопировать адрес", "link", full?.url, whole && /^https?:\/\//.test(t.target) ? { text: t.target, note: "как в ленте" } : undefined),
        got?.output !== undefined
          ? item("copy-out", "Скопировать вывод", "copy", { copy: outputText(got), note: got.outputTail !== undefined ? "начало и конец: середина слишком большая" : "целиком" })
          : t.preview && item("copy-out", "Скопировать вывод", "copy", { copy: t.preview, note: loading ? "загружаю целиком… пока — начало, как в ленте" : t.preview.length >= PREVIEW_CUT ? "начало, как в ленте" : undefined }),
        item("copy-step", "Скопировать текст шага", "copy", { copy: step }),
      ],
      [
        page && !onRunPage && item("goto", "Перейти к шагу", "goto", { note: kind === "jarvis" ? "разговор на всю страницу, на этом шаге" : "страница запуска на этом шаге", run: () => env.go(stepHref) }),
        page && item("copy-step-link", "Скопировать ссылку на шаг", "link", { copy: env.url(stepHref) }),
        quote && item("quote", "Процитировать в ответ", "quote", { run: () => quote(quoteText(`шаг: ${step}`)) }),
        s.sessionId && item("history", "Сессия в истории", "history", { run: () => env.go(sessionHref(s.sessionId!)) }),
      ],
    );
  },

  /** Карточка запуска или агента. Пункты и условия — как у кнопок страницы запуска (views/Run.tsx). */
  run(r, env) {
    const reply = env.reply(r.id);
    const copyReply =
      reply === undefined
        ? item("copy-reply", "Скопировать отчёт", "copy", { note: "загружаю ленту…" })
        : reply
          ? item("copy-reply", r.kind === "jarvis" ? "Скопировать последний ответ" : "Скопировать отчёт", "copy", { copy: reply, note: "последний ответ агента" })
          : null;
    if (r.kind === "jarvis")
      return groups([item("open", "Открыть разговор", "message", { run: () => env.openJarvis(leadOf(r)), note: r.survey ? `там ждёт опрос «${r.survey.title}»` : undefined })], [copyReply]);
    const href = runHref(r.id);
    const onPage = env.here === href;
    const working = r.status === "working" || r.status === "waiting";
    return groups(
      [
        !onPage && item("open", "Открыть страницу запуска", "open", { run: () => env.go(href) }),
        !onPage && item("newtab", "Открыть в новой вкладке", "newtab", { key: "Ctrl+клик", run: () => env.newTab(href) }),
        r.survey && r.status !== "working" && r.status !== "queued" && item("survey", "Ответить на опрос", "survey", { note: `«${r.survey.title}» · ${r.survey.count} вопр.`, run: () => env.go(href) }),
        r.pending > 0 && item("decision", "Открыть решение", "decision", { note: r.waitingFor ?? undefined, run: () => env.go(href) }),
        // исполнителю закрытого помощника писать некуда: ядро откажет — сначала «Передать Джарвису» на странице запуска
        (env.leadOpen?.(leadOf(r)) ?? true) && item("write", "Написать исполнителю", "message", { run: () => env.writeTo(r.id) }),
      ],
      [
        working && item("interrupt", "Прервать ход", "pause", { note: "сессия останется, можно написать дальше", run: () => env.interrupt(r.id) }),
        r.status !== "stopped" && item("stop", "Остановить", "stop", { danger: true, confirm: "Остановить? Процесс агента завершится", run: () => env.stop(r.id) }),
      ],
      [
        copyReply,
        item("copy-link", "Скопировать ссылку", "link", { copy: env.url(href) }),
        item("copy-cwd", "Скопировать путь папки", "folder", { copy: r.cwd }),
        docProject(r.projectId) && env.openFolder && item("explorer", "Открыть папку в Проводнике", "explorer", { note: "папка проекта этого запуска", run: () => env.openFolder!(r.projectId!) }),
      ],
      [
        r.projectId && item("project", `Проект ${env.projectName(r.projectId)}`, "project", { run: () => env.go(projectHref(r.projectId!)) }),
        r.sessionId && item("history", "Сессия в истории", "history", { run: () => env.go(sessionHref(r.sessionId!)) }),
        // Про исполнителя спрашиваем его ведущего: он его запустил и получит его отчёт. Закрытого помощника спросить нельзя
        (env.leadOpen?.(leadOf(r)) ?? true) &&
          item("ask", `Спросить ${askWho(leadOf(r), env).acc} про запуск`, "ask", {
          note: `уйдёт ${askWho(leadOf(r), env).dat} сообщением`,
          run: () => env.ask(`Что с запуском ${href} («${r.title}», ${env.projectName(r.projectId)})? Коротко: где он сейчас и нужно ли что-то от меня.`, leadOf(r)),
        }),
      ],
    );
  },

  /** Карточка проекта. Статус — те же четыре значения, что у меню на странице проекта. */
  project(p, env) {
    const href = projectHref(p.id);
    const recent = env.sessions(p.id).slice(0, 3);
    const live = p.kind !== "group";
    return groups(
      [
        env.here !== href && item("open", "Открыть проект", "open", { run: () => env.go(href) }),
        env.here !== href && item("newtab", "Открыть в новой вкладке", "newtab", { key: "Ctrl+клик", run: () => env.newTab(href) }),
        live && item("new", "Новая сессия в проекте", "play", { run: () => env.newSession(p.id) }),
      ],
      [{ kind: "group", label: "Статус" }, ...STATUS.map((s) => item(`status-${s.value}`, s.label, s.icon, { checked: p.status === s.value, run: () => p.status !== s.value && env.setStatus(p.id, s.value) }))],
      recent.length ? [{ kind: "group", label: "Последние сессии" }, ...recent.map((x) => item(`session-${x.id}`, x.title, "session", { side: x.when, run: () => env.go(sessionHref(x.id)) }))] : [],
      // Разделы страницы проекта (views/Project.tsx): карта — только когда есть PROJECT.md, сессии — когда были
      [
        { kind: "group", label: "На странице проекта" },
        p.hasProjectMd && item("to-map", "Карта проекта", "section", { run: () => env.go(projectHref(p.id, "map")) }),
        p.sessions > 0 && item("to-sessions", "Сессии", "section", { side: String(p.sessions), run: () => env.go(projectHref(p.id, "sessions")) }),
        item("to-tasks", "Что ждёт от тебя", "section", { run: () => env.go(projectHref(p.id, "tasks")) }),
      ],
      [
        p.path && item("copy-path", "Скопировать путь папки", "folder", { copy: p.path }),
        p.kind === "documents" && !!p.path && docProject(p.id) && env.openFolder && item("explorer", "Открыть в Проводнике", "explorer", { run: () => env.openFolder!(p.id) }),
        item("copy-link", "Скопировать ссылку", "link", { copy: env.url(href) }),
        item("ask", `Спросить ${askWho(env.activeLead ?? SENIOR, env).acc}, что с проектом`, "ask", {
          note: `уйдёт ${askWho(env.activeLead ?? SENIOR, env).dat} сообщением`,
          run: () => env.ask(`[Я говорю про проект ${p.name}, страница ${href}]\nЧто сейчас с проектом и что дальше? Коротко.`, env.activeLead ?? SENIOR),
        }),
      ],
    );
  },

  /** Реплика владельца или ответ агента в разговоре. */
  message(m, env) {
    const quote = env.quote?.(m.runId);
    return groups(
      [
        item("copy", "Скопировать", "copy", { copy: m.text }),
        item("copy-quote", "Скопировать цитатой", "quote", { copy: quoteText(m.text) }),
        quote && item("quote", "Процитировать в ответ", "quote", { run: () => quote(quoteText(m.text)) }),
        m.reuse && item("reuse", "Вернуть в поле ввода", "reuse", { run: m.reuse }),
      ],
      [m.branch && item("branch", "Попробовать иначе", "session", { note: "Новая ветка от этой реплики", run: m.branch })],
      [m.rewind && item("rewind", "Вернуть файлы к этому месту", "reuse", { note: "Сначала покажу список файлов", run: m.rewind })],
      [item("task", "Задачей в «От тебя»", "task", { note: taskText(m.text), run: () => env.addWaiting(taskText(m.text)) })],
    );
  },

  /** Файл в разговоре: карточка, миниатюра под текстом, чип или ссылка в тексте. */
  file(f, env) {
    const act = env.file?.(f);
    const here = !f.miss;
    return groups(
      [
        act && item("open", "Открыть", "open", { note: f.miss, run: act.open }),
        act && here && item("save", "Скачать", "download", { run: act.save }),
        act?.share && here && item("share", "Поделиться", "share", { run: act.share }),
      ],
      [
        item("copy-path", "Скопировать путь", "copy", { copy: f.path }),
        act?.reveal && here && item("explorer", "Показать в Проводнике", "explorer", { run: act.reveal }),
      ],
    );
  },
};

/** Пункты для выделенного текста: встают над пунктами элемента. */
export function selectionItems(text: string, runId: string | null, env: MenuEnv): MenuItem[] {
  const quote = runId ? env.quote?.(runId) : undefined;
  const long = tooLong(text);
  return [
    item("sel-copy", "Скопировать выделенное", "copy", { copy: text }),
    quote && item("sel-quote", "Процитировать выделенное в ответ", "quote", long ? { note: long } : { run: () => quote(quoteText(text)) }),
    item("sel-task", "Выделенное — задачей в «От тебя»", "task", { note: taskText(text), run: () => env.addWaiting(taskText(text)) }),
  ].filter((x): x is MenuItem => !!x);
}

/** Строка-заголовок меню: что за элемент. */
export function menuTitle<K extends MenuKind>(kind: K, s: Subjects[K], leadName?: (id: string) => string): string {
  if (kind === "tool") {
    const t = s as ToolSubject;
    return [t.label, t.t.target].filter(Boolean).join(" · ");
  }
  if (kind === "run") return (s as RunView).kind === "jarvis" ? (leadName?.(leadOf(s as RunView)) ?? "Джарвис") : (s as RunView).title;
  if (kind === "project" || kind === "file") return (s as ProjectSummary | FileSubject).name;
  return (s as MessageSubject).k === "user" ? "Твоё сообщение" : "Ответ";
}

// ---------- правила ----------

const EDITABLE = 'input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]';
interface Closest {
  closest(sel: string): unknown;
}
const isClosest = (x: unknown): x is Closest => !!x && typeof (x as Closest).closest === "function";

/** Правка текста: там меню и клавиши браузера остаются родными. */
export const inEditable = (target: unknown) => isClosest(target) && !!target.closest(EDITABLE);

/**
 * Отдать правую кнопку браузеру: Shift + правая кнопка мыши и поле ввода. Shift с клавиатуры (Shift+F10) сюда не
 * относится — его меню открывает по клавише, а не по событию contextmenu.
 */
export const wantsNative = (e: { shiftKey: boolean; target: unknown }) => e.shiftKey || inEditable(e.target);

/** Клавиша меню и Shift+F10 открывают меню с клавиатуры. */
export const isMenuKey = (e: { key: string; shiftKey: boolean; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }) =>
  !e.ctrlKey && !e.altKey && !e.metaKey && (e.key === "ContextMenu" || (e.key === "F10" && e.shiftKey));

/**
 * Место меню: у точки (x, y), а не помещается — по другую сторону от неё; align "end" — правым краем к x
 * (кнопка «⋯»). Никогда не выходит за поле в margin пикселей от края окна.
 */
export function placeMenu(p: { x: number; y: number; w: number; h: number; vw: number; vh: number; align?: "start" | "end"; margin?: number }) {
  const m = p.margin ?? 8;
  let left = p.align === "end" ? p.x - p.w : p.x;
  let top = p.y;
  const flipX = left + p.w > p.vw - m;
  const flipY = top + p.h > p.vh - m;
  if (flipX) left = p.align === "end" ? p.vw - m - p.w : p.x - p.w;
  if (flipY) top = p.y - p.h;
  left = Math.max(m, Math.min(left, p.vw - m - p.w));
  top = Math.max(m, Math.min(top, p.vh - m - p.h));
  return { left, top, origin: `${flipX || p.align === "end" ? "right" : "left"} ${flipY ? "bottom" : "top"}` };
}

/** Нажатие пункта: у опасного первое только взводит его, срабатывает второе по нему же. */
export function press(armed: string | null, it: MenuItem): { armed: string | null; fire: boolean } {
  if (it.confirm && armed !== it.id) return { armed: it.id, fire: false };
  return { armed: null, fire: true };
}

/** Переход по первой букве: следующий пункт после from, подпись которого начинается с буквы. -1 — нет такого. */
export function byLetter(labels: string[], from: number, letter: string): number {
  const l = letter.toLowerCase();
  for (let i = 1; i <= labels.length; i++) {
    const j = (from + i) % labels.length;
    if (labels[j]!.toLowerCase().startsWith(l)) return j;
  }
  return -1;
}

// ---------- что открыто ----------

export interface MenuRequest<K extends MenuKind = MenuKind> {
  kind: K;
  subject: Subjects[K];
  x: number;
  y: number;
  align?: "start" | "end";
  /** Куда вернуть фокус при закрытии. */
  back: { focus(): void } | null;
  /** Выделенный текст внутри элемента. */
  selection?: string;
  /** Элемент, у которого открыто меню: «⋯» показывает aria-expanded. */
  owner?: unknown;
  /** Меню открыл палец, который ещё лежит на экране: пока он не поднялся, его дрожь — не прокрутка мимо меню. */
  held?: boolean;
  /** Номер открытия: новое меню поверх открытого — новый экземпляр со своим фокусом. */
  n?: number;
}

let current: MenuRequest | null = null;
let opened = 0;
const subs = new Set<() => void>();
export function openMenu<K extends MenuKind>(req: MenuRequest<K>) {
  current = { ...(req as MenuRequest), n: ++opened };
  subs.forEach((f) => f());
}
export function closeMenu() {
  if (!current) return;
  current = null;
  subs.forEach((f) => f());
}
export function useMenuRequest(): MenuRequest | null {
  return useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => current,
  );
}

// ---------- поле ответа для «процитировать» ----------

/** Поле ввода разговора на экране: put — цитата в поле, send — сообщение тем же путём, что отправка из этого поля. */
export interface ReplyTarget {
  put: (text: string) => void;
  send: (text: string) => unknown;
}

/** Поля ввода на экране по запуску, которому они пишут: цитата и «Объясни проще» из ленты идут в разговор той же ленты. */
const replyTargets = new Map<string, ReplyTarget>();
export function setReplyTarget(runId: string, t: ReplyTarget): () => void {
  replyTargets.set(runId, t);
  return () => {
    if (replyTargets.get(runId) === t) replyTargets.delete(runId);
  };
}
export const replyTarget = (runId: string) => replyTargets.get(runId);
export const quoteTarget = (runId: string) => replyTargets.get(runId)?.put;
