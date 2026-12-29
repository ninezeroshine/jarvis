// Управление из панели: действия (POST в ядро), лента каждого запуска и состояние оболочки
// (открыт ли разговор с Джарвисом, окно новой сессии).
import { useMemo, useSyncExternalStore } from "react";
import type { ArsenalPrefs, AutonomyMode, DraftView, EngineInfo, Mode, ModelOption, ProjectStatus, RoleId, RolePick, RouteView, RunItem, RunView, Settings, StepDetail, SuggestedAction, UpdateId, UpdatesView } from "./types.ts";
import { announce, useStore } from "./store.ts";
import { modelName, setModelTitles } from "./format.ts";
import { modeOptions, programOf } from "./settings.ts";
import { threadAfter, type RunItemEvent } from "./thread.ts";
import type { ReviewResult } from "./review.ts";
import type { ReviewEntry, SavedEntry } from "../../../core/review.ts";
import { levelTitle, switchTitle, type TurnSettings } from "../../../core/engines/modes.ts";
import { MODEL_OPTIONS } from "./tierpick.ts";
import type { TurnMarks } from "./turn.ts";

// ---------- POST ----------

export async function post<T = unknown>(url: string, body: unknown): Promise<T> {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", "x-jarvis": "1" }, body: JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  // confirm — ядро просит подтверждения с последствием (закрытие помощника с работающими исполнителями): панель спросит и повторит
  if (!r.ok) throw Object.assign(new Error((j as { error?: string }).error ?? `ошибка ${r.status}`), { status: r.status, confirm: (j as { confirm?: unknown }).confirm === true });
  return j as T;
}

export async function act<T>(fn: () => Promise<T>, fail: string): Promise<T | null> {
  try {
    return await fn();
  } catch (e) {
    announce({ tone: "coral", title: fail, detail: (e as Error).message });
    return null;
  }
}

// ---------- ленты запусков ----------

/** Запись ленты не меняется на месте, а заменяется целиком: по ссылке на неё подписчик узнаёт, что изменилась именно его лента. */
interface Thread {
  items: RunItem[];
  rev: number;
  loaded: boolean;
  /** Ленту просили, но ядро её не отдало: причина словами. У уже загруженной ленты сбой перечитывания её не прячет. */
  error: string | null;
}
/** Только ленты, которые попросил экран (ensureThread): остальные ядро тоже присылает по событиям, но держать их незачем. */
const threads = new Map<string, Thread>();
const threadSubs = new Set<() => void>();
const setThread = (runId: string, th: Thread) => {
  threads.set(runId, th);
  threadSubs.forEach((f) => f());
};

/** Ленты, которые сейчас грузятся: одну ленту просят сразу несколько карточек, запрос нужен один. */
const threadsLoading = new Set<string>();
/** Ленты, которые попросили ещё раз во время загрузки: ответ в пути мог не застать последнее событие. */
const threadsStale = new Set<string>();

export async function loadThread(runId: string) {
  if (threadsLoading.has(runId)) {
    threadsStale.add(runId);
    return;
  }
  threadsLoading.add(runId);
  // Запись появляется вместе с запросом: по ней reloadThreads и события знают, что ленту ждут. Повтор снимает прошлую ошибку
  if (!threads.get(runId)?.loaded) setThread(runId, { items: [], rev: 0, loaded: false, error: null });
  try {
    const r = await fetch(`/api/runs/${runId}`);
    const j = (await r.json().catch(() => ({}))) as { items?: RunItem[]; rev?: number; error?: string };
    if (!r.ok || !j.items) throw new Error(j.error ?? `ядро ответило ${r.status}`);
    setThread(runId, { items: j.items, rev: j.rev ?? 0, loaded: true, error: null });
  } catch (e) {
    // Загруженная лента остаётся на экране: её догонит следующее событие или переподключение
    const th = threads.get(runId);
    if (!th?.loaded) setThread(runId, { items: [], rev: 0, loaded: false, error: (e as Error).message || "нет связи с ядром" });
  } finally {
    threadsLoading.delete(runId);
    if (threadsStale.delete(runId)) void loadThread(runId);
  }
}

/** Событие run-item. Пропуск по счётчику rev (потеряли событие при обрыве) — перечитываем ленту целиком. */
export function onRunItem(p: RunItemEvent) {
  const th = threads.get(p.runId);
  if (!th) return; // ленту никто не открывал
  // Загруженная лента это событие уже учла
  if (th.loaded && p.rev <= th.rev) return;
  const items = th.loaded && p.rev === th.rev + 1 ? threadAfter(th.items, p) : null;
  if (items) setThread(p.runId, { ...th, rev: p.rev, items });
  else void loadThread(p.runId);
}

/**
 * Чтение ленты без побочных эффектов; загрузку запускает ensureThread из эффекта компонента. Снимок — сама запись ленты:
 * событие другого запуска ссылку не меняет, и компонент не перерисовывается.
 */
export function useThread(runId: string | null): Thread | null {
  return useSyncExternalStore(
    (f) => (threadSubs.add(f), () => threadSubs.delete(f)),
    () => (runId ? (threads.get(runId) ?? null) : null),
  );
}

export function ensureThread(runId: string) {
  if (threads.get(runId)?.loaded || threadsLoading.has(runId)) return;
  void loadThread(runId);
}

/**
 * После обрыва связи перечитать открытые ленты и те, что не загрузились: события ленты ядро не хранит, и ход, который
 * закончился во время обрыва, иначе остался бы на экране незавершённым до следующего события.
 */
export function reloadThreads() {
  for (const runId of [...threads.keys()]) void loadThread(runId);
}

/**
 * Отправка из однострочного поля (многострочные — ui/Composer.tsx). Поле очищается сразу, чтобы ответ на нажатие был мгновенным; если ядро сообщение
 * не приняло, текст возвращается в поле, а не пропадает. true — сообщение принято.
 */
export async function sendFromField(text: string, setText: (update: (cur: string) => string) => void, deliver: () => Promise<unknown>): Promise<boolean> {
  setText(() => "");
  const ok = (await deliver()) !== null;
  if (!ok) setText((cur) => (cur.trim() ? `${text}\n${cur}` : text));
  return ok;
}

// ---------- действия ----------

// Реплика, новый разговор и пересменка ведущего (Джарвиса или помощника) — в lib/leads.ts: адресат там обязателен.
/** Правка настроек: только изменённые поля. У консультанта dailyCap: null снимает потолок. */
export interface SettingsPatch {
  /** Основная подписка: id программы; пустая строка — первая включённая. */
  mainEngine: string;
  /** Выбор по ролям: у роли — только изменённые поля. Пустая модель или мышление — «Авто». */
  roles: Partial<Record<RoleId, Partial<RolePick>>>;
  /** Все роли разом: auto — всё на основной, split — разделить обязанности между подписками. */
  rolesPreset: "auto" | "split";
  /** Первый запуск пройден. */
  setupDone: boolean;
  /** Раз в день сверять версии программ. */
  updateCheck: boolean;
  autoCleanup: boolean;
  /** Папки: списки целиком. Папка памяти начинает действовать после перезапуска ядра; пустая строка — обычное место. */
  projectRoots: string[];
  projectDirs: string[];
  memoryDir: string;
  /** Выключатели «Арсенала»: каждый список — целиком. */
  arsenal: Partial<ArsenalPrefs>;
  morning: Partial<Settings["morning"]>;
  autonomy: AutonomyMode;
  limitGuardPct: number;
  /** Порог своего лимита старшей модели; null — как общий. */
  topGuardPct: number | null;
  /** Консультаций старшей модели на задачу исполнителя, 0 — выключено. */
  consultCap: number;
  engineGuardPct: number;
  autoChainLimit: number;
  /** Автопересменка ведущих: выключатель, порог контекста и порог чипа тяжёлого разговора (0 — выключен). */
  autoHandoff: { enabled?: boolean; minCtx?: number; heavyCtx?: number };
  /** Пачка отчётов: минут ожидания остальных исполнителей, 0 — выключено. */
  reportWaitMin: number;
  /** Предел шагов на ход у исполнителя с правками (разведке и плану ядро даёт их долю). */
  workerTurns: number;
  /** Сжимать контекст исполнителя после стольких тысяч токенов; 0 — окно выбирает Claude Code. */
  workerCompactK: number;
  /** Подсказка следующей реплики под лентой Джарвиса и помощников. */
  leadSuggestions: boolean;
  /** Порог свободной памяти для старта исполнителей, ГБ; 0 — не ждать. */
  memFloorGb: number;
  webDomains: string[];
  consultants: Record<string, { on?: boolean; effort?: string; dailyCap?: number | null; drafts?: boolean }>;
  /** Браузер агентов: выключатель. */
  browser: { on?: boolean };
  /** Программы: id из списка ядра → включить или выключить. */
  engines: Record<string, { on: boolean }>;
  engineMinEffort: Record<string, string>;
  /** Уровни моделей программы: id → уровень → семья или null (без уровня); null вместо объекта — назначение по умолчанию. */
  engineTiers: Record<string, Partial<Record<"top" | "mid" | "low", string | null>> | null>;
  /** Свой порог лимита программы: id → порог или null (порог программы по умолчанию). */
  engineGuards: Record<string, number | null>;
}
export const updateSettings = (patch: Partial<SettingsPatch>) => act(() => post<Settings>("/api/settings", patch), "Настройка не сохранилась");
/** То же, но отказ — исключением: строка настройки показывает слова ядра у себя, а не в острове. */
export const saveSettings = (patch: Partial<SettingsPatch>) => post<Settings>("/api/settings", patch);
/** Сверить версии программ сейчас. Отказ — исключением: его показывает раздел «Обновления». */
export const checkUpdates = () => post<UpdatesView>("/api/updates/check", {});
/** Закрыть уведомление о версии: о ней больше не напомним, о следующей — скажем. */
export const dismissUpdate = (id: UpdateId, version: string) => act(() => post<UpdatesView>("/api/updates/dismiss", { id, version }), "Уведомление не закрыто");
/** Перечитать остаток лимита подписки консультанта: ядро спрашивает его у программы консультанта, модель не вызывается. */
export const refreshConsultantLimits = (id: string) => act(() => post<Settings>(`/api/consultants/${encodeURIComponent(id)}/limits`, {}), "Остаток лимита не прочитан");
export const setProjectStatus = (id: string, status: ProjectStatus) =>
  act(() => post<{ id: string; status: ProjectStatus }>(`/api/projects/${encodeURIComponent(id)}/status`, { status }), "Статус проекта не сохранился");
export const setProjectStatuses = (updates: Record<string, ProjectStatus>) =>
  act(() => post<{ updated: number }>("/api/projects/statuses", { updates }), "Статусы проектов не сохранились");
/** Чем начать запуск; modes — переключатели на весь запуск, turn — скорость первого хода. */
interface Launch {
  task: string;
  model: string;
  effort?: string;
  long?: import("../../../core/long-types.ts").Budget;
  modes?: string[];
  turn?: TurnSettings;
  mode: Mode;
  attachments?: string[];
  fallbacks?: string[];
}
export const startRun = (b: Launch & { projectId: string; title?: string; browser?: boolean; codexBrief?: boolean }) =>
  act(() => post<{ runId: string }>("/api/runs", b), "Сессия не запустилась");
/** Продолжить сессию из истории её копией; at — ветка от этой реплики агента. Папку и проект находит ядро. */
export const resumeSession = (b: Launch & { sessionId: string; at?: string }) =>
  act(() => post<{ runId: string }>("/api/runs", b), "Сессия не продолжилась");
/** Что будет с запуском из окна новой сессии: модель старта и причина резерва (core: runRoute). Ошибку окно показывает само. */
export const routeRun = (b: { model: string; mode: Mode; browser?: boolean; fallbacks: string[]; resumes?: number }) => post<RouteView>("/api/runs/route", b);
/**
 * runId в ответе — реплика ушла в другой разговор: в разговоре ведущего после паузы ядро начало новый (автопересменка).
 * turn — уровень и скорость только на ход, который начнёт эта реплика; sendId — номер отправки (lib/draft.ts).
 */
export const sendRun = (id: string, text: string, attachments: string[] = [], turn?: TurnSettings, sendId?: string) =>
  act(() => post<{ ok: true; runId?: string }>(`/api/runs/${id}/send`, { text, attachments, turn, sendId }), "Сообщение не отправлено");
export const interruptRun = (id: string) => act(() => post(`/api/runs/${id}/interrupt`, {}), "Не удалось прервать");
export const stopRun = (id: string) => act(() => post(`/api/runs/${id}/stop`, {}), "Не удалось остановить");
/** Один субагент или фоновая команда: ход агента идёт дальше. */
export const stopTask = (id: string, task: string) => act(() => post(`/api/runs/${id}/stop-task`, { task }), "Задача не остановлена");
export const setRunMode = (id: string, mode: Mode) => act(() => post(`/api/runs/${id}/mode`, { mode }), "Режим не сменился");
/** Уровень мышления исполнителя; пустая строка — «по умолчанию». */
export async function setRunEffort(id: string, effort: string): Promise<void> {
  if ((await act(() => post(`/api/runs/${id}/effort`, { effort }), "Мышление не сменилось")) !== null)
    announce({ tone: "lime", title: `Мышление исполнителя: ${effort ? levelTitle(effort) : "по умолчанию"}`, detail: effort ? EFFORT_COST : "Действует уровень самой модели" });
}
/** Переключатель запуска. Ответ приходит, когда программа его подтвердила; не приняла — причина словами ядра. */
export const setRunSwitch = (id: string, mode: string, on: boolean) => act(() => post(`/api/runs/${id}/switch`, { id: mode, on }), `${switchTitle(mode)} не ${on ? "включился" : "выключился"}`);
/** «Передать Джарвису»: исполнитель закрытого помощника переходит к Джарвису. Модель не зовётся. */
export const handoverRun = (id: string) => act(() => post(`/api/runs/${id}/handover`, {}), "Исполнитель не передан");
/** «Запустить всё равно»: запуск ждал исполнителя другого ведущего в своём проекте; дальше стартует сразу, если лимит не исчерпан. */
export const startAnyway = (id: string, guard?: string, expected?: string) => act(() => post(`/api/runs/${id}/anyway`, { guard, expected }), "Запуск не тронулся");
export const acceptResult = (id: string, resultId: string) => act(() => post(`/api/runs/${id}/accept-result`, { resultId }), "Итог не принят");
export const confirmDelivery = (id: string, reportId: string, attempt: string) => act(() => post(`/api/runs/${id}/resolve-report`, { reportId, attempt }), "Не удалось подтвердить доставку");
/** «Приостановить самых тяжёлых» при тревоге памяти: итог ядро присылает уведомлением само. */
export const pauseHeavy = () => act(() => post<{ paused: string[]; text: string }>("/api/machine/pause", {}), "Пауза не поставлена");
/** «Продолжить оборванные» после перезапуска ядра: исполнители стартуют волнами по брони памяти. */
export const resumeCut = (itemId: string) => act(() => post<{ started: number; skipped: number }>("/api/runs/resume-cut", { itemId }), "Продолжение не запущено");
export const answerProposal = (runId: string, itemId: string, accept: boolean, extra: { long?: import("../../../core/long-types.ts").Budget; model?: string; mode?: Mode; effort?: string; fast?: boolean; modes?: string[] } = {}) =>
  act(() => post<{ runId: string | null }>("/api/proposals", { runId, itemId, accept, ...extra }), "Предложение не обработано");
/** Полный шаг запуска из транскрипта. Ядро не ответило — исключение; данных нет — state "gone" со словами. */
export async function fetchStep(runId: string, stepId: string): Promise<StepDetail> {
  const r = await fetch(`/api/runs/${encodeURIComponent(runId)}/steps/${encodeURIComponent(stepId)}`, { headers: { "x-jarvis": "1" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error ?? `ошибка ${r.status}`);
  return j as StepDetail;
}
/** Папка проекта в Проводнике: ядро само находит папку по id проекта (core/folders.ts). */
export const openFolder = (projectId: string) => act(() => post<{ ok: boolean; name: string }>("/api/open", { project: projectId }), "Проводник не открылся");
/** Черновик правок с диффом каждого файла. Отказ — исключением со словами ядра: карточка показывает их на месте диффа. */
export async function fetchDraft(id: string): Promise<DraftView> {
  const r = await fetch(`/api/drafts/${id}`, { headers: { "x-jarvis": "1" } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j as { error?: string }).error ?? `ошибка ${r.status}`);
  return j as DraftView;
}
/** Клик владельца по карточке черновика. problem в ответе — черновик не лёг на проект, ничего не записано. */
export const decideDraft = (id: string, action: "apply" | "revert" | "decline") =>
  act(() => post<{ state: string; problem?: string }>(`/api/drafts/${id}/${action}`, {}), action === "apply" ? "Черновик не применён" : action === "revert" ? "Черновик не откачен" : "Черновик не отклонён");
export const pickAction = (runId: string, itemId: string, index: number) =>
  act(() => post<{ ok: boolean; action: SuggestedAction }>("/api/actions", { runId, itemId, index }), "Действие не выполнилось");
/** Ответы на лист опроса: уходят Джарвису сообщением владельца. Отказ ядра — уведомлением, лист и черновик остаются. */
export const answerSurvey = (id: string, body: unknown) => act(() => post<{ ok: boolean }>(`/api/surveys/${encodeURIComponent(id)}/answer`, body), "Ответы не отправлены");
export const closeSurvey = (id: string) => act(() => post<{ ok: boolean }>(`/api/surveys/${encodeURIComponent(id)}/close`, {}), "Опрос не закрыт");
export const restartCore = () => act(() => post<{ ok: boolean; managed: boolean }>("/api/system/restart", {}), "Не удалось перезапустить ядро");
export const shutdownCore = () => act(() => post<{ ok: boolean }>("/api/system/shutdown", {}), "Не удалось выключить ядро");
export const addTask = (text: string, section: string, project?: string | null) => act(() => post("/api/tasks", { action: "add", text, section, project }), "Задача не добавлена");
export const completeTask = (text: string) => act(() => post("/api/tasks", { action: "done", text }), "Задача не закрыта");
/**
 * Разбор «От тебя»: отметки без слов ядро закрывает само, остальное уходит ведущим. Отказ — исключением: лист показывает
 * причину у кнопки, а не только уведомлением.
 */
export const reviewTasks = (items: ReviewEntry[]) => post<ReviewResult>("/api/tasks/review", { items });
/** «Сохранить»: пункты со словами уйдут с моим следующим сообщением ведущему, без отдельного хода. Отказ — исключением. */
export const saveReview = (items: ReviewEntry[]) => post<ReviewResult>("/api/tasks/review/save", { items });
/** Вернуть сохранённые пункты в черновик: texts нет — все. */
export const dropSaved = (texts?: string[]) => act(() => post<{ items: SavedEntry[] }>("/api/tasks/review/saved/drop", texts ? { texts } : {}), "Сохранённое не снято");
export const undoReview = (id: string) => act(() => post<{ restored: string[]; missing: string[] }>(`/api/tasks/review/${encodeURIComponent(id)}/undo`, {}), "Закрытия не отменены");

// ---------- состояние оболочки ----------

export interface UiState {
  drawer: boolean;
  newSession: { open: boolean; projectId?: string; task?: string; codex?: boolean };
  focusPicker: boolean;
  focusDock: number; // счётчик: изменился — фокус в строку Джарвиса
  /** «Написать исполнителю» из меню: страница этого запуска ставит курсор в своё поле. */
  focusRun: { id: string; n: number } | null;
  /** Окно «Новый помощник». */
  newLead: boolean;
  /** Окно «Продолжить сессию»: id сессии истории; at — ветка от этой реплики агента, t — её время. */
  resume: { sessionId: string; at?: string; t?: number } | null;
  /** «Подумать глубже» и «Быстро» на ближайшее сообщение, по id ведущего или запуска (lib/turn.ts). */
  turn: Record<string, TurnMarks>;
}
let ui: UiState = { drawer: false, newSession: { open: false }, focusPicker: false, focusDock: 0, focusRun: null, newLead: false, resume: null, turn: {} };
const uiSubs = new Set<() => void>();
export const uiState = (): UiState => ui;
export function setUi(patch: Partial<UiState>) {
  ui = { ...ui, ...patch };
  uiSubs.forEach((f) => f());
}
export function useUi<T>(sel: (s: UiState) => T): T {
  return useSyncExternalStore(
    (f) => (uiSubs.add(f), () => uiSubs.delete(f)),
    () => sel(ui),
  );
}

export const openNewSession = (projectId?: string, task?: string) => setUi({ newSession: { open: true, projectId, task } });
export const openFocusPicker = () => setUi({ focusPicker: true });

// ---------- подписи ----------

/** Значок модели в списке: «авто» у модели по умолчанию, «свой лимит» — у модели со своим недельным лимитом (по ответу ядра). */
export const modelBadge = (m: ModelOption): string | undefined => (m.value === "default" ? "авто" : m.paid ? "за деньги" : m.ownLimit ? "свой лимит" : undefined);

/** Короткая подпись для переключателя: у ссылки на уровень — слово уровня («Рабочая»), у модели — её название. */
export const shortModelLabel = (m: ModelOption): string => (m.ref ? m.label.split(" — ")[0]! : m.label);

export const AUTONOMY_OPTIONS: { value: AutonomyMode; label: string; hint: string }[] = [
  { value: "delegate", label: "Делегирует сам", hint: "разведка, план и правки по твоему поручению запускаются сами; опасные команды исполнителей — с подтверждением" },
  { value: "inspect", label: "Только разведка", hint: "чтение и план запускает сам; правки файлов — только через карточку" },
  { value: "propose", label: "Спрашивать всё", hint: "любой запуск в проекте — только после твоего клика по карточке" },
];

export const MORNING_TIMES = [
  "06:00", "07:00", "07:30", "08:00", "08:30", "09:00", "09:30",
  "10:00", "10:30", "11:00", "12:00", "14:00", "16:00", "18:00", "20:00",
] as const;

/** Что получает запуск «с браузером» — одни слова на окне новой сессии, карточке предложения и странице запуска. Правила — docs/boundaries/browser.md. */
export const BROWSER_NOTE =
  "Агент работает в отдельном профиле Chrome «Агенты Jarvis» с твоими входами: сайты открывает без вопроса, отправка файла с диска — с твоего клика, кроме Турбо. Панель Jarvis ему закрыта.";

const NO_ENGINES: readonly EngineInfo[] = [];
/** Режимы запуска на модели model: пояснения называют программу, которая её ведёт. */
export function useModeOptions(model: string) {
  const models = useModels();
  const engines = useStore((s) => s.snap?.settings?.engineList) ?? NO_ENGINES;
  return useMemo(() => modeOptions(programOf(model, engines, models)), [model, engines, models]);
}

// ---------- уровень мышления ----------

/** Одна строка для панели рядом с выбором уровня. Сами пункты меню — lib/modes.ts. */
export const EFFORT_COST = "Чем выше уровень мышления, тем дольше ответ и быстрее уходит лимит подписки.";

/**
 * Уровень мышления запуска словами — одно место для всех подписей панели. Явный уровень — как есть; без него —
 * уровень, на котором процесс работает на деле, с пометкой «по умолчанию» («medium · по умолчанию»), а пока процесс
 * его не назвал (до первого хода) — просто «по умолчанию». null — подписи нет: у модели уровней нет. Идёт ход с «Подумать
 * глубже» — его уровень: «xhigh · этот ход».
 */
export function effortLabel(r: { model: string; effort?: string | null; appliedEffort?: string; turnEffort?: string }, models: readonly ModelOpt[]): string | null {
  if (r.turnEffort) return `${levelTitle(r.turnEffort)} · этот ход`;
  if (r.effort) return levelTitle(r.effort);
  if (r.appliedEffort) return `${levelTitle(r.appliedEffort)} · по умолчанию`;
  return models.find((m) => m.value === r.model)?.efforts?.length === 0 ? null : "по умолчанию";
}

/** Модель и уровень мышления одной строкой: «Opus 5.5 · high». Ход доводит замена — называется она: «Sonnet 5.6 вместо Opus 5.5 · high». */
export function runModelLabel(r: { model: string; standIn?: string; effort?: string | null; appliedEffort?: string; turnEffort?: string }, models: readonly ModelOpt[]): string {
  const e = effortLabel(r, models);
  const name = r.standIn ? `${modelName(r.standIn)} вместо ${modelName(r.model)}` : modelName(r.model);
  return e ? `${name} · ${e}` : name;
}

// Модели — у ядра, а ядро берёт их у включённых программ; запасной список нужен только до первого ответа.
type ModelOpt = ModelOption;
let modelsCache: ModelOpt[] | null = null;
let modelsLoading: Promise<ModelOpt[] | null> | null = null;
let modelsTriedAt = 0;
/** Пока ядро не отвечает, список моделей запрашивается не чаще этого — иначе запрос уходил на каждую перерисовку. */
const MODELS_RETRY_MS = 30e3;
const modelSubs = new Set<() => void>();

export async function refreshModels(force = true): Promise<ModelOpt[] | null> {
  try {
    const r = await fetch(`/api/models${force ? "?refresh=1" : ""}`);
    if (!r.ok) return null;
    return takeModels((await r.json()) as ModelOpt[]);
  } catch {
    // оставим запасной или старый список
  }
  return null;
}

/** Список от ядра: ответом на вопрос или событием models, когда сменились модели, цена режима или причина, почему его не включить. */
export function takeModels(list: ModelOpt[]): ModelOpt[] | null {
  if (!list?.length) return null;
  modelsCache = list;
  setModelTitles(list);
  modelSubs.forEach((f) => f());
  return list;
}

/** Связь с ядром рвалась: событие models могло пройти мимо. */
export const rereadModels = () => void (modelsCache && refreshModels(false));

/** Чаще этого список сам не перечитывается: включённая программа без входа моделей не отдаст и на десятый вопрос. */
const MODELS_GAP_MS = 10e3;
let modelsDue = 0;
let modelsReadAt = 0;
/**
 * Ядро прислало роли или настройки. Список моделей перечитывается, только если он отстал (behind — modelsBehind в
 * lib/settings.ts), иначе программа, ответившая позже срока ядра, появилась бы лишь после перезагрузки страницы. Идущий
 * запрос ждём: он мог уйти до новости, а мог уже её принести.
 */
export function modelsNews(behind: (models: readonly ModelOpt[]) => boolean): void {
  if (modelsLoading) return void modelsLoading.then(() => modelsNews(behind));
  const stale = () => behind(modelsCache ?? []);
  if (modelsDue || (!modelsCache && !modelSubs.size) || !stale()) return;
  modelsDue = window.setTimeout(() => {
    modelsDue = 0;
    if (!stale()) return;
    modelsReadAt = Date.now();
    void refreshModels(false);
  }, Math.max(0, modelsReadAt + MODELS_GAP_MS - Date.now()));
}

export function useModels(): readonly ModelOpt[] {
  useSyncExternalStore(
    (f) => (modelSubs.add(f), () => modelSubs.delete(f)),
    () => modelsCache,
  );
  if (!modelsCache && !modelsLoading && Date.now() - modelsTriedAt > MODELS_RETRY_MS) {
    modelsTriedAt = Date.now();
    modelsLoading = refreshModels(false).finally(() => (modelsLoading = null));
  }
  return modelsCache ?? MODEL_OPTIONS;
}

/**
 * Почему запуск ждёт старта — словами ядра (queuedWhy: лимит или исполнитель другого ведущего), без ссылки #/r/…, которая
 * в тексте для модели; ядро до этой сборки причины не присылает — «ждёт старта».
 */
export const queuedWords = (v: Pick<RunView, "queuedWhy" | "blockedBy">) =>
  (v.queuedWhy ?? v.blockedBy?.text ?? "ждёт старта").replace(/#\/r\/[\w-]+ /, "");

/** Состояние запуска словами. Лист опроса ход не держит: запуск с открытым листом стоит, но ждёт ответов владельца. */
export const statusLabel = (v: RunView) =>
  v.long && v.long.phase !== "working" ? ({ queued: "ждёт старта", paused: "на паузе", sleep: "ждёт продолжения", quota: "ждёт сброса лимита", survey: "ждёт ответов", finished: "долгая работа завершена" })[v.long.phase] :
  v.survey && v.status !== "working" && v.status !== "queued" && v.status !== "waiting"
    ? "ждёт твоих ответов на опрос"
    : ({ queued: "ждёт старта", working: v.doing ?? "работает", waiting: "ждёт твоего решения", idle: "ход завершён", error: "ошибка", stopped: "остановлена" })[v.status];
