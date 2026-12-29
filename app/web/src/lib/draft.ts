// Черновики полей ввода в localStorage: один формат и одно место для всех полей — Composer и нижней строки Джарвиса.
// Набранное переживает переход, закрытие окна и перезагрузку страницы. Отправленное лежит рядом, под ключом того же поля,
// пока ядро его не приняло: отказ бывает поздним, а поле к этому времени — уже другим или закрытым.
import { useSyncExternalStore } from "react";
import type { RunItem, TurnPicked } from "./types.ts";

export interface Draft {
  text: string;
  /** Id загруженных вложений; у строки без вложений список пуст. */
  ids: string[];
}

const name = (key: string) => `jarvis:draft:${key}`;

/** Битый или недоступный черновик — пустое поле, а не ошибка. */
export function readDraft(key: string): Draft {
  try {
    const d = JSON.parse(localStorage.getItem(name(key)) ?? "null") as { text?: unknown; ids?: unknown } | null;
    return {
      text: typeof d?.text === "string" ? d.text : "",
      ids: Array.isArray(d?.ids) ? d.ids.filter((x): x is string => typeof x === "string") : [],
    };
  } catch {
    return { text: "", ids: [] };
  }
}

export function writeDraft(key: string, text: string, ids: string[] = []) {
  try {
    if (!text && !ids.length) localStorage.removeItem(name(key));
    else localStorage.setItem(name(key), JSON.stringify({ text, ids }));
  } catch {
    // хранилище браузера переполнено или выключено — черновик просто не сохранится
  }
}

// ---------- отправленное, но ещё не принятое ----------

/** Непринятое сообщение; pick — что владелец отметил на его ход. */
interface Back extends Draft {
  pick?: TurnPicked;
  /** Номер отправки, если вернулось одно сообщение. */
  id?: string;
}
interface Sent extends Back {
  id: string;
}
const sentName = (key: string) => `jarvis:sent:${key}`;
/** Отправки этой страницы: на диске они на случай перезагрузки, а без хранилища живут только здесь. */
const sent = new Map<string, Sent[]>();
/** Ответа ядра ещё нет: полю такие не показываются. */
const flying = new Set<string>();
const subs = new Set<() => void>();
let version = 0;

function stored(key: string): Sent[] {
  try {
    const list = JSON.parse(localStorage.getItem(sentName(key)) ?? "[]") as unknown;
    return (Array.isArray(list) ? list : []).flatMap((x: Partial<Sent> | null) =>
      x && typeof x.id === "string" && typeof x.text === "string" ? [{ id: x.id, text: x.text, ids: Array.isArray(x.ids) ? x.ids.filter((i) => typeof i === "string") : [], ...(x.pick && typeof x.pick === "object" ? { pick: x.pick } : {}) }] : [],
    );
  } catch {
    return [];
  }
}

const sentOf = (key: string) => sent.get(key) ?? stored(key);

function putSent(key: string, list: Sent[]) {
  sent.set(key, list);
  try {
    if (list.length) localStorage.setItem(sentName(key), JSON.stringify(list));
    else localStorage.removeItem(sentName(key));
  } catch {
    // без хранилища отправленное переживёт смену экрана, но не перезагрузку страницы
  }
}

/** Номер отправки: с ним сообщение уходит ядру, и повтор с тем же номером второй раз не выполняется (core/once.ts). */
export const sendId = (): string => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8).padEnd(6, "0")}`;

/** Сообщение ушло ядру: до ответа оно лежит под ключом своего поля. */
export function sentKeep(key: string, d: Draft, id: string) {
  flying.add(id);
  putSent(key, [...sentOf(key).filter((x) => x.id !== id), { id, text: d.text, ids: d.ids }]);
}

/** Ядро приняло сообщение, или его уже вернули в поле. */
export function sentDone(key: string, id: string) {
  flying.delete(id);
  putSent(key, sentOf(key).filter((x) => x.id !== id));
}

/** Ядро отказало, а поля, из которого писали, на экране нет: текст ждёт его под тем же ключом и вернётся, когда оно появится. */
export function sentBack(id: string) {
  flying.delete(id);
  version++;
  subs.forEach((f) => f());
}

const RETURNED = "jarvis:returned";
/** Дольше неотправленное вложение ядро не держит; старую реплику из ленты возвращают её меню. */
const RETURN_MS = 24 * 3600e3;
/** Уже возвращённые реплики: разговор бывает открыт на двух страницах, а отметка в ленте остаётся навсегда. */
const returned = new Set<string>();

/**
 * Программа отказалась начать ход (miss: returned): реплика владельца и её файлы ложатся к непринятому своего поля, один раз.
 * Следом владелец мог дописать другую реплику, поэтому смотрится вся лента, а не последняя запись.
 */
export function sentReturned(key: string, items: readonly RunItem[]) {
  const back = items.filter((x) => x.k === "user" && x.miss === "returned" && !returned.has(x.id) && Date.now() - x.t < RETURN_MS) as Extract<RunItem, { k: "user" }>[];
  if (!back.length) return;
  let known: string[] = [];
  try {
    const list = JSON.parse(localStorage.getItem(RETURNED) ?? "[]") as unknown;
    if (Array.isArray(list)) known = list.filter((x): x is string => typeof x === "string");
    localStorage.setItem(RETURNED, JSON.stringify([...known, ...back.map((x) => x.id)].slice(-100)));
  } catch {
    // без хранилища реплика вернётся ещё раз после перезагрузки страницы
  }
  for (const x of back) returned.add(x.id);
  const fresh = back.filter((x) => !known.includes(x.id));
  if (!fresh.length) return;
  putSent(key, [...sentOf(key), ...fresh.map((x) => ({ id: x.id, text: x.text, ids: (x.files ?? []).map((f) => f.id), ...(x.pick ? { pick: x.pick } : {}) }))]);
  version++;
  subs.forEach((f) => f());
}

/** Забрать непринятое этого поля: отказы и то, на что страница ответа не дождалась (её перезагрузили). null — нечего. */
export function sentTake(key: string): Back | null {
  const back = sentOf(key).filter((x) => !flying.has(x.id));
  if (!back.length) return null;
  putSent(key, sentOf(key).filter((x) => flying.has(x.id)));
  const pick: TurnPicked = Object.assign({}, ...back.map((x) => x.pick));
  return { text: back.map((x) => x.text).filter(Boolean).join("\n"), ids: back.flatMap((x) => x.ids), ...(Object.keys(pick).length ? { pick } : {}), ...(back.length === 1 ? { id: back[0]!.id } : {}) };
}

/** Меняется, когда непринятое ждёт своего поля. */
export const useSentBack = (): number => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => version);
