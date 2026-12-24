// Состояние панели: снимок ядра плюс поток изменений по SSE. Браузер сам переподключается и
// присылает Last-Event-ID; ядро досылает пропущенное или говорит reset — тогда перечитываем снимок.
import { useSyncExternalStore } from "react";
import type { AlarmView, Indexing, LeadView, Limits, Live, MachineView, ProjectSummary, RoleView, RunItem, RunView, SessionSummary, Settings, Snapshot, SystemInfo, TaskLine, UpdatesView } from "./types.ts";
import { modelsNews, onRunItem, reloadThreads } from "./control.ts";
import { modelsBehind } from "./settings.ts";
import { awayNews, probeNews, queueAnn, diffRuns } from "./derive.ts";
import { notifyAway } from "./notify.ts";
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
}

let state: State = { snap: null, conn: "connecting", error: null, announcements: [], keysRev: 0 };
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
    if (b?.state === "working" && l.state === "turn") {
      announce({ tone: "amber", title: "Твой ход", detail: name, href: `#/s/${l.sessionId}` });
    } else if (b && b.state === "turn" && l.state === "working") {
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
/** Снимок заново. Зовут и настройки после смены папок: проекты и состояние папок приходят только в нём. */
export async function loadSnapshot(): Promise<void> {
  if (snapRetry) clearTimeout(snapRetry);
  snapRetry = null;
  try {
    const r = await fetch("/api/snapshot");
    if (!r.ok) throw new Error(`ядро ответило ${r.status}`);
    set({ snap: (await r.json()) as Snapshot, error: null });
  } catch (e) {
    set({ error: (e as Error).message || "нет связи" });
    snapRetry ??= window.setTimeout(loadSnapshot, 3000);
  }
}

/** «Повторить» на экране без снимка: ошибка сменяется загрузкой, и ядро спрашивается сразу, не дожидаясь своей попытки. */
export function retrySnapshot() {
  set({ error: null });
  void loadSnapshot();
}

let es: EventSource | null = null;
let lastId = "";
let lastSeen = Date.now();
let retry: number | null = null;
const SILENCE = 25e3; // ядро шлёт ping раз в 10 с; тишина дольше — связь потеряна

export function start() {
  if (es) return;
  loadSnapshot();
  connect();
  // Сторож: прокси может держать мёртвое соединение открытым, и onerror не придёт.
  setInterval(() => {
    if (Date.now() - lastSeen > SILENCE) {
      set({ conn: "down" });
      connect();
    }
  }, 5e3);
}

function connect() {
  es?.close();
  lastSeen = Date.now();
  es = new EventSource(`/api/events${lastId ? `?since=${lastId}` : ""}`);
  es.onopen = () => {
    const wasDown = state.conn === "down";
    lastSeen = Date.now();
    set({ conn: "open" });
    if (wasDown) {
      loadSnapshot();
      reloadThreads();
    }
  };
  es.onerror = () => {
    set({ conn: "down" });
    // Ответ не 200 (ядро лежит за прокси) закрывает EventSource навсегда — переподключаемся сами.
    if (es?.readyState === EventSource.CLOSED && !retry) {
      retry = window.setTimeout(() => {
        retry = null;
        connect();
      }, 2000);
    }
  };
  const on = <T,>(type: string, fn: (d: T) => void) =>
    es!.addEventListener(type, (e) => {
      const me = e as MessageEvent;
      lastSeen = Date.now();
      if (me.lastEventId) lastId = me.lastEventId;
      fn(JSON.parse(me.data) as T);
    });
  on<object>("ping", () => {
    if (state.conn !== "open") set({ conn: "open" });
  });
  on<Live[]>("live", (live) => {
    if (state.snap) diffLive(state.snap.live, live);
    patchSnap({ live });
  });
  on<SessionSummary>("session", (s) => state.snap && patchSnap({ sessions: upsertSession(state.snap.sessions, s) }));
  on<Limits>("limits", (limits) => patchSnap({ limits }));
  on<ProjectSummary[]>("projects", (projects) => patchSnap({ projects }));
  on<Indexing>("index", (indexing) => patchSnap({ indexing }));
  on<object>("reset", () => loadSnapshot());
  on<RunView[]>("runs", (runs) => {
    if (state.snap) {
      const { projects, leads } = state.snap;
      diffRuns(state.snap.runs, runs, leads).forEach(announce);
      notifyAway(awayNews(state.snap.runs, runs, (id) => projects.find((p) => p.id === id)?.name ?? "проект", leads));
    }
    patchSnap({ runs });
  });
  on<LeadView[]>("leads", (leads) => patchSnap({ leads }));
  on<AlarmView[]>("alarms", (alarms) => patchSnap({ alarms }));
  on<MachineView>("machine", (machine) => patchSnap({ machine }));
  on<{ runId: string; rev: number; item: RunItem }>("run-item", (p) => onRunItem(p));
  on<TaskLine[]>("tasks", (tasks) => patchSnap({ tasks }));
  // Набор программ приходит настройками, а кто на чём работает — ролями; порядок событий — дело ядра
  const checkModels = () => modelsNews((models) => modelsBehind(state.snap?.roles ?? [], state.snap?.settings?.engineList ?? [], models));
  on<Settings>("settings", (settings) => (patchSnap({ settings }), checkModels()));
  on<RoleView[]>("roles", (roles) => (patchSnap({ roles }), checkModels()));
  on<UpdatesView>("updates", (updates) => patchSnap({ updates }));
  on<SystemInfo>("system", (system) => patchSnap({ system }));
  on<object>("keys", () => set({ keysRev: state.keysRev + 1 }));
  on<{ href: string }>("navigate", ({ href }) => go(href));
  on<Omit<Announcement, "id">>("notice", (n) => announce(n));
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
