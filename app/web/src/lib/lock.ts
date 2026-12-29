// Замок панели, открытой издалека: через час без касаний содержимое закрыто, пока человек не подтвердит, что это он. Час считает
// ядро (core/remote/login.ts), здесь — отметки о касаниях, экран замка (ui/LockScreen.tsx) и ожидание: запрос, отклонённый
// из-за замка, стоит и уходит ещё раз, когда отперли. Страница под замком не перезагружается, поэтому черновик, открытый файл
// и место в ленте остаются как были.
import { useSyncExternalStore } from "react";
import { enter, finger, type Challenge } from "./entry.ts";

/** Тот же час, что у ядра (LOCK_MS в core/remote/login.ts). */
const LOCK_MS = 3600e3;
/** Отметка о касании уходит не чаще. */
const MARK_MS = 60e3;

export interface Lock {
  /** Чем отпирать; null — ядро ещё не ответило, заперт ли вход. */
  by: "finger" | "password" | null;
  /** Идёт запрос или ждём палец. */
  busy: boolean;
  /** Почему не вышло. */
  said: string | null;
}

let lock: Lock | null = null;
const subs = new Set<() => void>();
function put(next: Lock | null): void {
  lock = next;
  subs.forEach((f) => f());
}
export const useLock = (): Lock | null => useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => lock);

let free: { wait: Promise<void>; go: () => void } | null = null;
/** Ждать, пока отопрут; не заперто — сразу. */
export const unlocked = (): Promise<void> => free?.wait ?? Promise.resolve();
export const isLocked = (): boolean => lock !== null;

/** Что делает остальная панель: check — спросить ядро, где вход; out — вход кончился. */
let hooks = { check: (): void => undefined, out: (): void => undefined };
let stream = { pause: (): void => undefined, resume: (): void => undefined };
/** Поток событий под замком не нужен: ядро его уже оборвало. */
export const onLock = (pause: () => void, resume: () => void): void => void (stream = { pause, resume });

const channel = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("jarvis-lock") : null;
/** Последнее касание, о котором знает ядро, — в любой вкладке этого браузера. */
let last = Date.now();
let markedAt = 0;
let prompt: AbortController | null = null;

/** Спрятать содержимое сразу, до ответа ядра: заперт ли вход, оно скажет следом. Соседние вкладки прячутся вместе с этой. */
export function cover(tell = true): void {
  if (lock) return;
  if (tell) channel?.postMessage("shut");
  let go = () => undefined as void;
  free = { wait: new Promise((r) => (go = r)), go };
  document.documentElement.dataset.locked = "";
  for (const m of document.querySelectorAll<HTMLMediaElement>("audio, video")) m.pause();
  // Видео на весь экран и в отдельном окошке — мимо страницы
  if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  if (document.pictureInPictureElement) void document.exitPictureInPicture().catch(() => undefined);
  put({ by: null, busy: true, said: null });
  stream.pause();
}

/** Содержимое снова видно. Отперли здесь, в соседней вкладке, или вход и не был заперт. */
export function uncover(): void {
  if (!lock) return;
  prompt?.abort();
  bare();
  // Ядро ещё не заперлось, а здесь час вышел: переспросить через минуту, а не каждый раз
  if (Date.now() - last >= LOCK_MS) last = Date.now() - LOCK_MS + MARK_MS;
  put(null);
  stream.resume();
  free?.go();
  free = null;
}
/** Снять только саму завесу: страница кончилась, и показать надо её последние слова. */
export const bare = (): void => void delete document.documentElement.dataset.locked;

/** Ядро сказало «заперт» и чем отпирать. Отпечаток спрашивается сам, если человек смотрит на экран; пароль вводит он сам. */
export function shut(by: "finger" | "password"): void {
  cover();
  if (lock?.by !== null) return;
  put({ by, busy: false, said: null });
  asked = by === "password";
  attend();
}
/** Ядро не ответило, заперт ли вход. */
export function unsure(): void {
  if (lock && !lock.by) put({ by: null, busy: false, said: "Нет связи с домашним компьютером. Проверь интернет и попробуй ещё раз" });
}

let asked = false;
function attend(): void {
  if (!lock || document.visibilityState !== "visible" || !document.hasFocus()) return;
  if (!lock.by) return void (lock.busy || hooks.check());
  if (asked) return;
  asked = true;
  void unlock(undefined, true);
}

/** «Отпереть»: отпечатком, а вход паролем — паролем. self — спросили без нажатия: отказ браузера тогда не ошибка человека. */
export async function unlock(password?: string, self = false): Promise<void> {
  if (!lock || lock.busy) return;
  if (!lock.by) return put({ by: null, busy: true, said: null }), hooks.check();
  /** Ответ пришёл, когда уже отперли в соседней вкладке, — его не ждут. */
  const say = (by: Lock["by"], said: string | null) => lock && put({ by, busy: false, said });
  put({ ...lock, busy: true, said: null });
  try {
    let answer: object = { password };
    if (password === undefined) {
      const o = await enter<Challenge & { password: true }>("unlock/options");
      if (o.status === 401) return hooks.out();
      if (o.body.password) return void say("password", null);
      if (!o.body.challenge) return void say("finger", o.body.error ?? "Домашний компьютер не отвечает: возможно, он выключен или спит");
      prompt = new AbortController();
      const response = await finger(o.body as Challenge, prompt.signal);
      if (!response) return void say("finger", self ? null : "Не подтвердилось. Нажми «Отпереть» и попробуй ещё раз");
      answer = { response };
    }
    const r = await enter("unlock", answer);
    if (r.status === 401) return hooks.out();
    if (r.status !== 200) return void say(password === undefined ? "finger" : "password", r.body.error ?? "Не получилось. Попробуй ещё раз");
    last = Date.now();
    channel?.postMessage("open");
    uncover();
  } catch {
    say(password === undefined ? "finger" : "password", "Нет связи с домашним компьютером. Проверь интернет и попробуй ещё раз");
  }
}

/** Человек коснулся панели: ядру — отметка, не чаще раза в минуту. */
async function mark(e: Event): Promise<void> {
  if (!e.isTrusted) return;
  look(); // касание после часа тишины уже ничего не открывает
  if (lock || Date.now() - markedAt < MARK_MS) return;
  markedAt = Date.now();
  try {
    const { status } = await enter("touch");
    if (status !== 200) return hooks.check();
    last = Date.now();
    channel?.postMessage("touch");
  } catch {
    markedAt = 0; // нет связи: отметится следующее касание
  }
}

/** Час вышел — закрыть сразу, спросить потом. */
function look(): void {
  if (lock || Date.now() - last < LOCK_MS) return;
  cover();
  hooks.check();
}

/** Следить за касаниями и временем. Зовётся один раз и только издалека. */
export function watchLock(h: typeof hooks): void {
  hooks = h;
  for (const e of ["pointerdown", "keydown", "wheel"]) addEventListener(e, (x) => void mark(x), { capture: true, passive: true });
  // Под замком клавиши — только его экрану: Ctrl K закрыл бы файл, Esc — панель разговора
  for (const e of ["keydown", "keyup"]) addEventListener(e, (x) => lock && x.stopImmediatePropagation(), true);
  // Запустить видео можно и мимо страницы: кнопкой в шторке телефона или на наушниках
  document.addEventListener("play", (e) => lock && (e.target as HTMLMediaElement).pause(), true);
  // Телефон достали из кармана, вернулись на вкладку или кнопкой «Назад»
  for (const e of ["visibilitychange", "focus", "pageshow", "online"])
    (e === "visibilitychange" ? document : window).addEventListener(e, () => {
      if (document.visibilityState !== "visible") return;
      look();
      attend();
    });
  setInterval(look, MARK_MS / 2);
  channel?.addEventListener("message", ({ data }: MessageEvent<"open" | "touch" | "shut">) => {
    if (data === "shut") {
      if (lock) return;
      cover(false);
      return hooks.check();
    }
    last = Date.now();
    if (data === "open" && lock) hooks.check();
  });
}
