// Состояние панели: снимок ядра плюс поток изменений по SSE. Браузер сам переподключается и
// присылает Last-Event-ID; ядро досылает пропущенное или говорит reset — тогда перечитываем снимок.
import { useSyncExternalStore } from "react";
import type { ActionRun, AlarmView, Indexing, LeadView, Limits, Live, MachineView, ModelOption, ProjectSummary, RemoteView, RoleView, RunView, SessionSummary, Settings, Snapshot, SystemInfo, TaskLine, UpdatesView } from "./types.ts";
import { modelsNews, onRunItem, reloadThreads, rereadModels, takeModels } from "./control.ts";
import type { RunItemEvent } from "./thread.ts";
import { tabStream, type Frame, type StreamMsg } from "./stream.ts";
import { modelsBehind } from "./settings.ts";
import { questionText, probeNews, queueAnn, diffRuns } from "./derive.ts";
import type { News } from "../../../core/news.ts";
import { notifyHome, openNotify } from "./notify.ts";
import { AWAY, checkSession, onGone } from "./away.ts";
import { onLock } from "./lock.ts";
import { go } from "./router.ts";

export type Conn = "connecting" | "open" | "down";

export interface Announcement {
  id: number;
  tone: "lime" | "amber" | "coral" | "plain";
  title: string;
  detail?: string;
  href?: string;
  /** pause-heavy — тревога памяти: в строке кнопка «Приостановить самых тяжёлых», строка держится дольше. */
  action?: "drawer" | "pause-heavy";
  /** Составлено панелью по снимку (diffRuns), и ядро говорит о том же подробнее: его объявление заменяет это (queueAnn). */
  brief?: boolean;
}

interface State {
  snap: Snapshot | null;
  conn: Conn;
  error: string | null;
  announcements: Announcement[];
  /** Растёт на каждое событие keys: страница «Ключи» перечитывает список. Само событие данных не несёт. */
  keysRev: number;
  /** Доступ издалека: у каждого устройства свой вид, поэтому в общем снимке его нет. null — ещё не прочитан. */
  remote: RemoteView | null;
  remoteError: string | null;
}

let state: State = { snap: null, conn: "connecting", error: null, announcements: [], keysRev: 0, remote: null, remoteError: null };
const subs = new Set<() => void>();

function set(patch: Partial<State>) {
  state = { ...state, ...patch };
  subs.forEach((f) => f());
}

function patchSnap(patch: Partial<Snapshot>) {
  if (state.snap) set({ snap: { ...state.snap, ...patch } });
}

/**
 * Ведущий из ответа ядра (создание, смена модели) — в снимок сразу, не дожидаясь события leads: иначе вкладка только что
 * заведённого помощника на миг показала бы «не найден». Следующее событие leads всё равно заменит список целиком.
 */
export function upsertLead(lead: LeadView) {
  const list = state.snap?.leads ?? [];
  patchSnap({ leads: list.some((l) => l.id === lead.id) ? list.map((l) => (l.id === lead.id ? lead : l)) : [...list, lead] });
}
export function dropLead(id: string) {
  patchSnap({ leads: (state.snap?.leads ?? []).filter((l) => l.id !== id) });
}
/** Открыт ли ведущий по последнему снимку ядра; null — снимка ещё нет, и сверить не с чем. */
export function leadOpen(id: string): boolean | null {
  return state.snap ? !!state.snap.leads?.some((l) => l.id === id) : null;
}

export function useStore<T>(select: (s: State) => T): T {
  return useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => select(state),
  );
}

let annId = 0;
export function announce(a: Omit<Announcement, "id">) {
  const item = { ...a, id: ++annId };
  set({ announcements: queueAnn(state.announcements, item) });
  // Тревога с кнопкой держится дольше: за пять секунд владелец не успеет нажать
  setTimeout(() => set({ announcements: state.announcements.filter((x) => x.id !== item.id) }), a.action === "pause-heavy" ? 30_000 : 5200);
}

function diffLive(prev: Live[], next: Live[]) {
  const before = new Map(prev.map((l) => [l.sessionId, l]));
  for (const l of next) {
    if (l.runId) continue; // у запусков из панели свои объявления (diffRuns), а имя в реестре служебное
    const b = before.get(l.sessionId);
    const name = l.name ?? l.title ?? "Сессия";
    if (l.state === "waiting" && b?.state !== "waiting") {
      announce({ tone: "amber", title: questionText(l), detail: name, href: `#/s/${l.sessionId}` });
    } else if (b && b.state !== "turn" && l.state === "turn") {
      announce({ tone: "amber", title: "Твой ход", detail: name, href: `#/s/${l.sessionId}` });
    } else if (b && b.state !== "working" && l.state === "working") {
      announce({ tone: "lime", title: "Агент взялся за работу", detail: name, href: `#/s/${l.sessionId}` });
    } else if (!b && prev.length) {
      announce({ tone: "plain", title: "Новая сессия", detail: name, href: `#/s/${l.sessionId}` });
    }
  }
}

function upsertSession(list: SessionSummary[], s: SessionSummary): SessionSummary[] {
  const rest = list.filter((x) => x.id !== s.id);
  const i = rest.findIndex((x) => (x.lastAt ?? 0) <= (s.lastAt ?? 0));
  if (i === -1) rest.push(s);
  else rest.splice(i, 0, s);
  return rest;
}

let snapRetry: number | null = null;
/** Номер запроса снимка: из двух запросов в пути верен последний, поздний ответ прежнего не нужен. */
let snapAsk = 0;
/** События состояния, пришедшие, пока снимок в пути: лягут поверх него. Состояние приходит целиком, хватает последнего каждого вида. */
let during: Map<string, Frame> | null = null;

/** Снимок заново. Зовут и настройки после смены папок: проекты и состояние папок приходят только в нём. */
export async function loadSnapshot(): Promise<void> {
  if (snapRetry) clearTimeout(snapRetry);
  snapRetry = null;
  const mine = ++snapAsk;
  during ??= new Map();
  try {
    const r = await fetch("/api/snapshot");
    if (!r.ok) throw new Error(`ядро ответило ${r.status}`);
    const snap = (await r.json()) as Snapshot;
    if (mine !== snapAsk) return;
    const late = [...during.values()];
    during = null;
    set({ snap, error: null });
    // Без объявлений: их дали эти же события, когда пришли
    for (const f of late) if (Number(f.id) > snap.seq) STATE[f.type]!(JSON.parse(f.data), true);
  } catch (e) {
    if (mine !== snapAsk) return;
    set({ error: (e as Error).message || "нет связи" });
    snapRetry ??= window.setTimeout(loadSnapshot, 3000);
  }
}

/** Доступ издалека: ответ на кнопку или перечитанный. */
export const setRemote = (remote: RemoteView): void => set({ remote, remoteError: null });
let remoteAsk = 0;
export async function loadRemote(): Promise<void> {
  const mine = ++remoteAsk;
  try {
    const r = await fetch("/api/remote", { headers: { "x-jarvis": "1" } });
    const j = (await r.json().catch(() => ({}))) as RemoteView & { error?: string };
    if (!r.ok) throw new Error(r.status === 404 ? "Перезапусти ядро, чтобы увидеть доступ издалека" : (j.error ?? `ядро ответило ${r.status}`));
    if (mine === remoteAsk) setRemote(j);
  } catch (e) {
    if (mine === remoteAsk) set({ remoteError: e instanceof TypeError ? "Нет связи с ядром" : (e as Error).message });
  }
}

/** «Повторить» на экране без снимка: ошибка сменяется загрузкой, и ядро спрашивается сразу, не дожидаясь своей попытки. */
export function retrySnapshot() {
  set({ error: null });
  void loadSnapshot();
}

// Набор программ приходит настройками, а кто на чём работает — ролями; порядок событий — дело ядра
const checkModels = () => modelsNews((models) => modelsBehind(state.snap?.roles ?? [], state.snap?.settings?.engineList ?? [], models));

/** События, которые меняют снимок. replay — событие ложится поверх только что пришедшего снимка: объявление уже было. */
const STATE: Record<string, (d: any, replay: boolean) => void> = {
  live: (live: Live[], replay) => {
    if (state.snap && !replay) diffLive(state.snap.live, live);
    patchSnap({ live });
  },
  session: (s: SessionSummary) => state.snap && patchSnap({ sessions: upsertSession(state.snap.sessions, s) }),
  limits: (limits: Limits) => patchSnap({ limits }),
  projects: (projects: ProjectSummary[]) => patchSnap({ projects }),
  index: (indexing: Indexing) => patchSnap({ indexing }),
  runs: (runs: RunView[], replay) => {
    if (state.snap && !replay) diffRuns(state.snap.runs, runs, state.snap.leads).forEach(announce);
    patchSnap({ runs });
  },
  leads: (leads: LeadView[]) => patchSnap({ leads }),
  alarms: (alarms: AlarmView[]) => patchSnap({ alarms }),
  machine: (machine: MachineView) => patchSnap({ machine }),
  tasks: (tasks: TaskLine[]) => patchSnap({ tasks }),
  settings: (settings: Settings) => (patchSnap({ settings }), checkModels()),
  roles: (roles: RoleView[]) => (patchSnap({ roles }), checkModels()),
  updates: (updates: UpdatesView) => patchSnap({ updates }),
  actions: (actions: ActionRun[]) => patchSnap({ actions }),
  system: (system: SystemInfo) => patchSnap({ system }),
};
/** Остальные события: снимок их не несёт. */
const OTHER: Record<string, (d: any) => void> = {
  reset: () => void loadSnapshot(),
  "run-item": (p: RunItemEvent) => onRunItem(p),
  models: (list: ModelOption[]) => takeModels(list),
  keys: () => set({ keysRev: state.keysRev + 1 }),
  remote: () => void loadRemote(),
  navigate: ({ href }: { href: string }) => go(href),
  notice: (n: Omit<Announcement, "id">) => announce(n),
  news: (n: News) => notifyHome(n),
};

let started = false;
export function start() {
  if (started) return;
  started = true;
  // Поток — раньше снимка: что случилось после него, придёт событием
  const stream = tabStream(onStream, reread);
  onGone(stream.close);
  onLock(stream.pause, stream.resume);
  void loadSnapshot();
  void loadRemote();
  openNotify();
}

/** Что-то могло пройти мимо: и снимок, и открытые ленты — заново. */
function reread() {
  void loadSnapshot();
  void loadRemote();
  reloadThreads();
  rereadModels();
}

function onStream(m: StreamMsg) {
  if (m.k === "ev") return onEvent(m);
  // Поток рвётся и от обрыва, и от отзыва: что из двух, скажет отдельный запрос
  if (AWAY && m.k === "down") void checkSession();
  if (m.k === "alive" || m.k === state.conn) return;
  const back = m.k === "open" && state.conn === "down";
  set({ conn: m.k });
  if (back) reread();
}

function onEvent(f: Frame) {
  const apply = STATE[f.type];
  if (!apply) return OTHER[f.type]?.(JSON.parse(f.data));
  if (during) {
    // Состояние целиком — последнее своего вида; сессии приходят по одной
    const key = f.type === "session" ? `session ${(JSON.parse(f.data) as SessionSummary).id}` : f.type;
    during.delete(key);
    during.set(key, f);
  }
  // Снимок уже новее этого события
  if (state.snap && f.id && Number(f.id) <= state.snap.seq) return;
  apply(JSON.parse(f.data), false);
}

/**
 * «Снять» и «Изменить» будильника из панели (DELETE и PATCH /api/alarms/:id). Ответ ядра — новый список в снимок;
 * отказ — словами ядра строкой у самого будильника, поэтому возвращается текст ошибки, а не тост; null — получилось.
 */
export async function alarmAction(id: string, patch?: { pct?: number; at?: string; cycles?: number; ttlHours?: number }): Promise<string | null> {
  try {
    const r = await fetch(`/api/alarms/${encodeURIComponent(id)}`, {
      method: patch ? "PATCH" : "DELETE",
      headers: { "x-jarvis": "1", ...(patch ? { "content-type": "application/json" } : {}) },
      ...(patch ? { body: JSON.stringify(patch) } : {}),
    });
    const j = (await r.json().catch(() => ({}))) as { alarms?: AlarmView[]; error?: string };
    if (j.alarms) patchSnap({ alarms: j.alarms });
    return r.ok ? null : (j.error ?? `Ядро ответило ${r.status}`);
  } catch (e) {
    return `Ядро не ответило: ${(e as Error).message}`;
  }
}

/** Уточнить лимит одной программы-исполнителя по кнопке в её блоке настроек: модель не вызывается. */
export async function probeEngineLimits(id: string, title: string): Promise<void> {
  const mark = (running: boolean) =>
    state.snap?.limits?.engines && patchSnap({ limits: { ...state.snap.limits, engines: state.snap.limits.engines.map((e) => (e.engine === id ? { ...e, probe: { ...e.probe, running, ...(running ? { lastError: null } : {}) } } : e)) } });
  mark(true);
  try {
    const r = await fetch(`/api/limits/engines/${encodeURIComponent(id)}`, { method: "POST", headers: { "x-jarvis": "1" } });
    const j = (await r.json()) as { ok?: boolean; error?: string; limits?: Limits };
    if (j.limits) patchSnap({ limits: j.limits });
    else mark(false);
    if (j.ok) announce({ tone: "lime", title: `Лимит ${title} уточнён` });
    else announce({ tone: "coral", title: `Лимит ${title} не уточнён`, detail: j.error });
  } catch (e) {
    mark(false);
    announce({ tone: "coral", title: "Ядро не ответило", detail: (e as Error).message });
  }
}

/** «Уточнить» у «Лимитов подписок»: ядро спрашивает все включённые программы, модель не вызывается. ownName — см. subscriptions. */
export async function probeLimits(ownName: string): Promise<void> {
  const mark = (running: boolean) => state.snap?.limits && patchSnap({ limits: { ...state.snap.limits, probe: { ...state.snap.limits.probe, running, ...(running ? { lastError: null } : {}) } } });
  mark(true);
  try {
    const r = await fetch("/api/limits/probe", { method: "POST", headers: { "x-jarvis": "1" } });
    const j = (await r.json()) as { ok?: boolean; error?: string; limits?: Limits };
    if (!j.limits) throw new Error(j.error ?? `ядро ответило ${r.status}`);
    patchSnap({ limits: j.limits });
    announce(probeNews(j.limits, Date.now(), ownName, state.snap?.settings?.engineList ?? [], j.ok ? null : (j.error ?? "причина не названа")));
  } catch (e) {
    mark(false);
    announce({ tone: "coral", title: "Лимиты не уточнены", detail: (e as Error).message });
  }
}
