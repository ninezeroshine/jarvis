// Уведомления этого браузера: включены ли, о чём, и показ. О чём сказать, решает ядро (core/news.ts). Дома показывает сама
// страница, когда она не перед глазами. Издалека показывает служебный скрипт (public/sw.js), и панель может быть закрыта.
// Выключено, пока владелец не нажмёт сам: разрешение браузер спрашивает только по клику.
import { useSyncExternalStore } from "react";
import { NEWS_KINDS, type News, type NewsKind } from "../../../core/news.ts";
import { AWAY } from "./away.ts";
import { base64 } from "./entry.ts";
import { go } from "./router.ts";

/**
 * on, off; blocked — браузер запретил их этой странице; unsupported — не умеет; install — iPhone даёт их только панели с экрана
 * «Домой»; password — вошли паролем, слать некуда; loading, error — ядро ещё не ответило или не ответило вовсе.
 */
export type NotifyState = "on" | "off" | "blocked" | "unsupported" | "install" | "password" | "loading" | "error";
export interface NotifyView {
  state: NotifyState;
  kinds: readonly NewsKind[];
}

const KEY = "jarvis-notify", SEEN = "jarvis-notify-seen";
/** Чаще этого уведомление на том же месте не всплывает заново: текст обновляется молча. */
const QUIET_MS = 30e3;

/** Что выбрано в этом браузере; null — выключено. Дома это вся настройка, издалека — память о выборе: подписка лежит у ядра. */
function stored(): NewsKind[] | null {
  try {
    const raw = localStorage.getItem(KEY);
    // «1» записала панель, где галочек ещё не было: всё
    const v = raw === "1" ? NEWS_KINDS : (JSON.parse(raw ?? "null") as unknown);
    return Array.isArray(v) ? NEWS_KINDS.filter((k) => v.includes(k)) : null;
  } catch {
    return null; // хранилище браузера закрыто (приватный режим): настройка не запоминается
  }
}
function store(kinds: readonly NewsKind[] | null): void {
  try {
    if (kinds) localStorage.setItem(KEY, JSON.stringify(kinds));
    else localStorage.removeItem(KEY);
  } catch {
    // см. stored
  }
}

/** Ответ ядра о подписке этого браузера (core/push.ts). */
interface Subscribed {
  can: boolean;
  key: string | null;
  kinds: NewsKind[] | null;
}
let remote: Subscribed | null = null;
let failed = false;

const apple = () => /iPhone|iPad/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
function read(): NotifyView {
  const is = (state: NotifyState, kinds: readonly NewsKind[] = NEWS_KINDS): NotifyView => ({ state, kinds });
  if (typeof Notification === "undefined" || (AWAY && !("serviceWorker" in navigator && "PushManager" in window))) return is(AWAY && apple() ? "install" : "unsupported");
  if (Notification.permission === "denied") return is("blocked");
  if (AWAY && !remote) return is(failed ? "error" : "loading");
  if (AWAY && !remote!.can) return is("password");
  const kinds = AWAY ? remote!.kinds : stored();
  return kinds && Notification.permission === "granted" ? is("on", kinds) : is("off");
}

let now: NotifyView = read();
const subs = new Set<() => void>();
function renew(): void {
  now = read();
  subs.forEach((f) => f());
}
export const useNotify = (): NotifyView => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => now);

// ---------- Подписка у ядра: только издалека ----------

async function ask(method: "GET" | "POST" | "DELETE", body?: object): Promise<void> {
  const r = await fetch("/api/push", { method, headers: { "x-jarvis": "1", ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const j = (await r.json().catch(() => ({}))) as Subscribed & { error?: string };
  if (!r.ok) throw new Error(j.error ?? "Домашний компьютер не ответил: попробуй ещё раз");
  remote = j;
}
export async function rereadNotify(): Promise<void> {
  failed = false;
  try {
    await ask("GET");
  } catch {
    failed = true;
  }
  renew();
}

async function subscribe(kinds: readonly NewsKind[]): Promise<void> {
  const reg = await navigator.serviceWorker.register("/sw.js");
  await navigator.serviceWorker.ready;
  const was = await reg.pushManager.getSubscription(), old = was?.options.applicationServerKey;
  // Подписка под другим ключом: доступ настраивали заново, и прежние уведомления служба не примет
  if (was && (!old || base64(old) !== remote!.key)) await was.unsubscribe();
  const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: remote!.key! });
  await ask("POST", { sub: sub.toJSON(), kinds });
}

/** Включить с этими галочками; null — выключить. Не вышло — исключение со словами для владельца. */
export async function setNotify(kinds: readonly NewsKind[] | null): Promise<void> {
  try {
    if (!kinds) {
      if (AWAY) {
        await ask("DELETE");
        const reg = await navigator.serviceWorker.getRegistration();
        await (await reg?.pushManager.getSubscription())?.unsubscribe();
      }
      store(null);
      return clear();
    }
    // Первым делом: браузер спрашивает разрешение, только пока помнит о нажатии
    const may = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
    if (may !== "granted") throw new Error(may === "denied" ? "Браузер запретил их этой странице" : "Браузер не дал разрешения");
    if (AWAY) await (now.state === "on" ? ask("POST", { kinds }) : subscribe(kinds));
    store(kinds);
  } catch (e) {
    // Ошибки самого браузера — по-английски и не о том
    if (e instanceof DOMException) throw new Error("Браузер не смог подписаться на уведомления: проверь интернет и попробуй ещё раз");
    throw e instanceof TypeError ? new Error("Нет связи с домашним компьютером: попробуй ещё раз") : e;
  } finally {
    renew();
  }
}

// ---------- Показ ----------

/** Панель не перед глазами: вкладка скрыта или окно браузера не в фокусе. */
const hidden = () => document.visibilityState !== "visible" || !document.hasFocus();
const shown = new Map<string, Notification>();
const lastAt = new Map<string, number>();

/** Владелец вернулся в панель: уведомления убираются. */
function clear(): void {
  shown.forEach((n) => n.close());
  shown.clear();
  lastAt.clear();
  if (AWAY && remote?.kinds) void navigator.serviceWorker.getRegistration().then((r) => r?.getNotifications()).then((list) => list?.forEach((n) => n.close()), () => undefined);
}

/** Уже показала соседняя вкладка. */
function told(id: string): boolean {
  try {
    if (localStorage.getItem(SEEN) === id) return true;
    localStorage.setItem(SEEN, id);
  } catch {
    // без хранилища покажут обе: метка у уведомления одна, на экране останется одно
  }
  return false;
}

/** Дома: показать новость ядра. На место панели — одно уведомление: следующее событие заменяет его, а не встаёт в очередь. */
export function notifyHome(n: News): void {
  if (AWAY || now.state !== "on" || !hidden() || (n.kind !== "device" && !now.kinds.includes(n.kind)) || told(n.id)) return;
  const quiet = Date.now() - (lastAt.get(n.href) ?? 0) < QUIET_MS;
  if (!quiet) lastAt.set(n.href, Date.now());
  try {
    // renotify — поле Chrome и Edge, в типах TypeScript его нет
    const opts = { body: n.body, tag: n.href, renotify: !quiet, silent: quiet, requireInteraction: n.kind === "device" } as NotificationOptions;
    const note = new Notification(n.title, opts);
    note.onclick = () => {
      window.focus();
      go(n.href);
      note.close();
    };
    shown.set(n.href, note);
  } catch {
    // браузер отказал в показе (разрешение отозвано на лету): событие осталось на острове панели
  }
}

/** Зовётся один раз при старте панели. */
export function openNotify(): void {
  document.addEventListener("visibilitychange", () => !hidden() && clear());
  // Разрешение меняют и в настройках браузера
  window.addEventListener("focus", () => (clear(), renew()));
  if (!AWAY || !("serviceWorker" in navigator)) return;
  // Коснулись уведомления, а панель открыта: скрипт выводит её вперёд и называет место
  navigator.serviceWorker.addEventListener("message", ({ data }: MessageEvent<{ href?: string }>) => data.href && go(data.href));
  navigator.serviceWorker.startMessages();
  void rereadNotify().then(async () => {
    // Служба доставки сменила адрес, и ядро забыло прежний, а владелец не выключал: подписаться заново молча
    const mine = stored();
    if (!mine || !remote?.can || remote.kinds || Notification.permission !== "granted") return;
    await subscribe(mine).catch(() => undefined);
    renew();
  });
}
