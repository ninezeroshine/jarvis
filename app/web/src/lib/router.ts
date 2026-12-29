// Маршруты на hash: экранов мало, библиотека роутера не нужна.
import { useSyncExternalStore } from "react";
import { SENIOR, leadHref } from "./derive.ts";

export type Route =
  // Разговор ведущего: lead — id помощника (#/a/<id>; пустая строка — адрес помощника с кривым id), без поля — Джарвис (#/).
  // Поле не id: смена вкладки не перемонтирует страницу.
  // at — шаг разговора (из меню шага в боковой панели): страница прокручивает к нему
  // side — телефон: на экране не разговор, а то, что на компьютере стоит рядом с ним («Сводка», у запуска — «Детали»)
  | { name: "jarvis"; lead?: string; at?: string; side?: true }
  | { name: "bridge" }
  | { name: "projects" }
  // to — раздел страницы проекта, к которому прокрутить (PROJECT_SECTIONS)
  | { name: "project"; id: string; to?: ProjectSection }
  | { name: "sessions" }
  | { name: "session"; id: string; at?: number }
  // at — id шага в ленте запуска: страница прокручивает к нему и подсвечивает
  | { name: "run"; id: string; at?: string; side?: true }
  // разбор изменений этого запуска: замечания к строкам и возврат
  | { name: "changes"; id: string }
  | { name: "arsenal" }
  | { name: "keys" }
  // разбор «От тебя» — лист отметок по пунктам раздела «Жду»
  | { name: "waiting" }
  // настройки; section — открытый раздел (SECTIONS в ui/settings/registry.tsx), нет — первый
  | { name: "settings"; section?: string }
  // первый запуск: подписки, основная, папки. Пока он не пройден, стоит на месте главного экрана
  | { name: "setup" };

/** Разделы страницы проекта, к которым ведут пункты меню карточки проекта. */
export const PROJECT_SECTIONS = ["map", "sessions", "tasks", "commands", "context"] as const;
export type ProjectSection = (typeof PROJECT_SECTIONS)[number];
const STEP_AT = /^[\w-]{1,100}$/;
/** У помощника id из строчных латинских букв и цифр; у Джарвиса — SENIOR. */
const LEAD_ID = /^[a-z0-9]{1,32}$/;

export function parse(hash: string): Route {
  const [p, q] = hash.replace(/^#/, "").split("?");
  const parts = (p ?? "").split("/").filter(Boolean);
  const params = new URLSearchParams(q ?? "");
  const side = params.get("view") === "side" ? { side: true as const } : {};
  switch (parts[0]) {
    case "monitor":
    case "bridge":
      return { name: "bridge" };
    case "projects":
      return { name: "projects" };
    case "p":
    {
      const to = params.get("to");
      if (!parts[1]) return { name: "projects" };
      return { name: "project", id: decodeURIComponent(parts[1]), ...((PROJECT_SECTIONS as readonly string[]).includes(to ?? "") ? { to: to as ProjectSection } : {}) };
    }
    case "sessions":
      return { name: "sessions" };
    case "s":
      return parts[1] ? { name: "session", id: parts[1], at: params.has("at") ? Number(params.get("at")) : undefined } : { name: "sessions" };
    case "r":
    {
      const at = params.get("at") ?? "";
      if (parts[1] && parts[2] === "changes") return { name: "changes", id: parts[1] };
      return parts[1] ? { name: "run", id: parts[1], ...(STEP_AT.test(at) ? { at } : {}), ...side } : { name: "sessions" };
    }
    case "arsenal":
      return { name: "arsenal" };
    case "keys":
      return { name: "keys" };
    case "waiting":
      return { name: "waiting" };
    case "settings": {
      const section = parts[1] ?? "";
      return { name: "settings", ...(STEP_AT.test(section) ? { section } : {}) };
    }
    case "setup":
      return { name: "setup" };
    case "a": {
      const at = params.get("at") ?? "";
      // Кривой id и #/a/jarvis — не помощник: пустой lead экран показывает как «Помощник закрыт или не найден», а не Джарвиса
      const lead = LEAD_ID.test(parts[1] ?? "") && parts[1] !== SENIOR ? parts[1]! : "";
      return { name: "jarvis", lead, ...(STEP_AT.test(at) ? { at } : {}), ...side };
    }
    default: {
      const at = params.get("at") ?? "";
      return { name: "jarvis", ...(STEP_AT.test(at) ? { at } : {}), ...side };
    }
  }
}

let current = parse(location.hash);
const subs = new Set<() => void>();
const sync = () => {
  current = parse(location.hash);
  subs.forEach((f) => f());
};
window.addEventListener("hashchange", sync);
// Ссылка на уже открытый адрес hashchange не даёт, а человек ждёт, что экран откроется: маршрут приходит новым объектом,
// и экран, которому это важно, начинает с начала (поиск в настройках уступает место разделу)
document.addEventListener("click", (e) => {
  if (e.ctrlKey || e.metaKey || e.shiftKey) return; // откроется в другой вкладке, эта остаётся как была
  if (e.target instanceof Element && e.target.closest("a")?.getAttribute("href") === location.hash) sync();
});

export function useRoute(): Route {
  return useSyncExternalStore(
    (f) => (subs.add(f), () => subs.delete(f)),
    () => current,
  );
}

export const href = {
  jarvis: (at?: string) => `#/${at ? `?at=${encodeURIComponent(at)}` : ""}`,
  /** Вкладка ведущего: Джарвис — #/, помощник — #/a/<id>. */
  lead: leadHref,
  monitor: () => "#/monitor",
  bridge: () => "#/monitor",
  projects: () => "#/projects",
  project: (id: string, to?: ProjectSection) => `#/p/${encodeURIComponent(id)}${to ? `?to=${to}` : ""}`,
  sessions: () => "#/sessions",
  session: (id: string, at?: number) => `#/s/${id}${at ? `?at=${at}` : ""}`,
  run: (id: string, at?: string) => `#/r/${id}${at ? `?at=${encodeURIComponent(at)}` : ""}`,
  changes: (id: string) => `#/r/${id}/changes`,
  arsenal: () => "#/arsenal",
  keys: () => "#/keys",
  waiting: () => "#/waiting",
  settings: (section?: string) => `#/settings${section ? `/${section}` : ""}`,
  setup: () => "#/setup",
};

/** Тот же экран второй стороной: адрес свой, поэтому «Назад» телефона возвращает к разговору. */
export const sideOf = (h: string) => `${h}?view=side`;

export function go(h: string) {
  if (location.hash !== h) location.hash = h;
  else sync();
}

export function section(r: Route): "jarvis" | "bridge" | "projects" | "sessions" | "arsenal" | "keys" | "settings" {
  if (r.name === "project") return "projects";
  if (r.name === "session" || r.name === "run" || r.name === "changes") return "sessions";
  if (r.name === "waiting" || r.name === "setup") return "jarvis";
  return r.name;
}
