// Место на экране: поиск, фильтр и прокрутка возвращаются, когда человек вернулся на страницу. Живёт, пока жива вкладка, и
// переживает её перезагрузку: телефон выгружает страницу из памяти, а запертый вход издалека открывает её заново.
import { useState } from "react";

/** Место по имени: в памяти, а на уходе со страницы — в sessionStorage. Кончился вход издалека — стирается с ним (away.ts). */
export function placeMap<T>(name: string): Map<string, T> {
  const key = `jarvis:place:${name}`;
  let map = new Map<string, T>();
  try {
    const v = JSON.parse(sessionStorage.getItem(key) ?? "[]") as unknown;
    if (Array.isArray(v)) map = new Map(v as [string, T][]);
  } catch {
    // хранилище закрыто или запись битая: место начинается заново
  }
  const save = () => {
    try {
      sessionStorage.setItem(key, JSON.stringify([...map]));
    } catch {
      // без хранилища место живёт до перезагрузки
    }
  };
  // Спрятанную вкладку телефон выгружает молча, поэтому не только на уходе
  document.addEventListener("visibilitychange", () => document.visibilityState === "hidden" && save());
  addEventListener("pagehide", save);
  return map;
}

let boot: string | null = location.hash;
addEventListener("hashchange", () => (boot = null));
/** Страница открылась прямо здесь: перезагрузили, вернули из памяти или вошли заново. Её первый экран возвращается на своё место. */
export const bootedHere = () => boot === location.hash;

const kept = placeMap<unknown>("kept");

/** useState, который помнит значение по имени и после ухода с экрана: поиск и фильтр списка. */
export function useKept<T>(name: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => (kept.has(name) ? (kept.get(name) as T) : initial));
  return [
    value,
    (v) => {
      kept.set(name, v);
      setValue(v);
    },
  ];
}

const tops = placeMap<number>("tops");
/** Списки, из которых уходят в карточку и возвращаются: место помнится, каким бы путём ни вернулись — «Назад» или ссылкой. */
const LISTS = ["#/sessions", "#/projects"];
/** Ленты держат прокрутку сами (RunThread, useScrollMemory), ссылка на шаг или раздел сама встаёт к своему месту. */
const OWN = /^#\/(r\/|a\/|\?|$)|[?&](at|to)=/;

/** Прокрутили страницу: место пишется сразу — к моменту ухода высота уже другая. */
export const keepTop = () => void tops.set(location.hash, window.scrollY);

let stop: (() => void) | null = null;
let returned = false;
/** На этой странице уже были и вернулись кнопками браузера: место своё, прокручивать её к чему-то ещё нельзя. */
export const onOldPlace = () => returned;

/**
 * Экран сменился. Новый открывается с начала; список и страница, на которую вернулись кнопками браузера, — там, где их
 * оставили. Запись истории, на которой уже были, помечена в history.state: у новой записи метки нет.
 */
export function enterPage() {
  stop?.();
  const hash = location.hash;
  const back = !!(history.state as { seen?: boolean } | null)?.seen || bootedHere();
  returned = back && tops.has(hash);
  if (!back) history.replaceState({ ...(history.state as object | null), seen: true }, "");
  const top = !OWN.test(hash) && (back || LISTS.includes(hash)) ? (tops.get(hash) ?? 0) : 0;
  window.scrollTo({ top });
  if (top && window.scrollY < top - 1) stop = chase(hash, top);
}

/** Страница ещё грузится и короче нужного: дотягиваемся, пока она растёт, но не дольше двух секунд и не споря с человеком. */
function chase(hash: string, top: number): () => void {
  const until = performance.now() + 2000;
  let raf = 0;
  const end = () => {
    cancelAnimationFrame(raf);
    for (const e of ["wheel", "touchstart", "keydown", "mousedown"]) window.removeEventListener(e, end);
  };
  const tick = () => {
    if (location.hash !== hash) return end();
    window.scrollTo({ top });
    if (window.scrollY >= top - 1 || performance.now() > until) return end();
    raf = requestAnimationFrame(tick);
  };
  for (const e of ["wheel", "touchstart", "keydown", "mousedown"]) window.addEventListener(e, end, { passive: true });
  raf = requestAnimationFrame(tick);
  return end;
}
