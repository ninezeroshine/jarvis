// Системные уведомления браузера, когда вкладка панели не на переднем плане: карточка ждёт клика, исполнители
// закончили, Джарвис ответил. Выключено по умолчанию; разрешение браузера спрашивается только по клику владельца
// на выключателе. Настройка живёт в этом браузере (localStorage): разрешение на уведомления тоже у браузера, а не у ядра.
// Текст уведомления собирает awayNews (derive.ts): проект и суть, без команды, ключей и текста отчёта.
import { useSyncExternalStore } from "react";
import type { AwayNews } from "./derive.ts";
import { go } from "./router.ts";

/** on — включены; off — выключены; blocked — браузер запретил их этой странице; unsupported — браузер не умеет. */
export type NotifyState = "on" | "off" | "blocked" | "unsupported";

const KEY = "jarvis-notify";
/** Чаще этого уведомление с той же меткой не всплывает заново: текст обновляется молча. */
const QUIET_MS = 30e3;
const subs = new Set<() => void>();

function stored(): boolean {
  try {
    return localStorage.getItem(KEY) === "1";
  } catch {
    return false; // хранилище браузера закрыто (приватный режим): настройка не запоминается
  }
}

export function notifyState(): NotifyState {
  if (typeof Notification === "undefined") return "unsupported";
  if (Notification.permission === "denied") return "blocked";
  return stored() && Notification.permission === "granted" ? "on" : "off";
}

/** Включить или выключить. Разрешение браузер спрашивает здесь — по клику владельца, не при загрузке панели. */
export async function setNotify(on: boolean): Promise<NotifyState> {
  try {
    if (!on) {
      localStorage.removeItem(KEY);
      seen();
    } else if (typeof Notification !== "undefined") {
      const p = Notification.permission === "default" ? await Notification.requestPermission() : Notification.permission;
      if (p === "granted") localStorage.setItem(KEY, "1");
    }
  } catch {
    // запрос разрешения или хранилище недоступны: состояние ниже скажет «выключены»
  }
  subs.forEach((f) => f());
  return notifyState();
}

export function useNotifyState(): NotifyState {
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), notifyState);
}

/** Панель не перед глазами: вкладка скрыта или окно браузера не в фокусе. */
const away = () => document.visibilityState !== "visible" || !document.hasFocus();

const shown = new Map<string, Notification>();
const count = new Map<string, number>();
const lastAt = new Map<string, number>();

/** Владелец вернулся в панель: уведомления убираются, счёт начинается заново. */
function seen() {
  shown.forEach((n) => n.close());
  shown.clear();
  count.clear();
  lastAt.clear();
}
document.addEventListener("visibilitychange", () => !away() && seen());
window.addEventListener("focus", seen);

/**
 * Показать события. На метку — одно уведомление: следующее событие заменяет его, а не встаёт в очередь; карточки
 * считаются («Ждут твоего решения: 3»). Чаще QUIET_MS замена идёт молча, без нового всплытия и звука.
 */
export function notifyAway(news: AwayNews[]) {
  if (!news.length || notifyState() !== "on" || !away()) return;
  for (const tag of new Set(news.map((n) => n.tag))) {
    const group = news.filter((n) => n.tag === tag);
    const last = group.at(-1)!;
    const total = (count.get(tag) ?? 0) + group.length;
    count.set(tag, total);
    const many = tag === "card" && total > 1;
    const quiet = Date.now() - (lastAt.get(tag) ?? 0) < QUIET_MS;
    if (!quiet) lastAt.set(tag, Date.now());
    try {
      // renotify — поле Chrome и Edge, в типах TypeScript его нет
      const opts = { body: many ? `${last.who}: ${last.body}` : last.body, tag: `jarvis-${tag}`, renotify: !quiet, silent: quiet } as NotificationOptions;
      const note = new Notification(many ? `Ждут твоего решения: ${total}` : last.title, opts);
      note.onclick = () => {
        window.focus();
        go(last.href);
        note.close();
      };
      shown.set(tag, note);
    } catch {
      // браузер отказал в показе (разрешение отозвано на лету): событие осталось на острове панели
    }
  }
}
