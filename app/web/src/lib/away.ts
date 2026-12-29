// Панель, открытая издалека (docs/boundaries/remote.md): вход кончился — уйти и ничего не оставить, заперт — закрыть экран и
// ждать, действие просит отпечаток — спросить и повторить тот же запрос. Один слой поверх fetch, поэтому экраны о входе не
// знают. Дома здесь не выполняется ничего.
import { base64, finger, plain, type Challenge, type EntryState } from "./entry.ts";
import { bare, cover, isLocked, shut, uncover, unlocked, unsure, watchLock } from "./lock.ts";

/** Страницу отдал внешний слушатель ядра: он ставит в неё эту метку. */
export const AWAY = typeof document !== "undefined" && !!document.querySelector('meta[name="jarvis-away"]');
/** Почему кнопки или раздела издалека нет. */
export const HOME_ONLY = "Это доступно только с домашнего компьютера";

const channel = AWAY && typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("jarvis-away") : null;
let leaving = false;
/** Идёт действие, которое кончает и этот вход: куда уйти, решит оно само (finish). */
let finishing = false;
let stop: () => void = () => undefined;
/** Что остановить, когда вход кончился: поток событий живёт мимо fetch. */
export const onGone = (fn: () => void): void => void (stop = fn);

/** Все вкладки уходят на страницу входа. */
function go(erase: boolean, tell: boolean): void {
  if (leaving || finishing || !AWAY) return;
  leaving = true;
  stop();
  if (tell) channel?.postMessage(erase ? "out" : "waits");
  if (erase) wipe();

  location.replace(`/auth/${location.hash}`);
}
/** Вход кончился: черновики, непринятые сообщения и настройки этого браузера стираются. */
export const leave = (tell = true): void => go(true, tell);
/** Вход ещё ждёт «Это я»: он откроется, поэтому в браузере не стирается ничего. */
const hold = (tell = true): void => go(false, tell);

/**
 * Отказ ядра по входу: 401 — кончился, 423 — ждёт «Это я» или заперт. true — вход был заперт, и его уже отперли: отклонённый
 * запрос ядро не выполняло, его можно слать снова.
 */
export async function refused(status: number, state?: EntryState): Promise<boolean> {
  if (!AWAY) return false;
  if (status === 401) leave();
  if (status !== 423) return false;
  if (state !== "locked") {
    hold();
    return false;
  }
  cover();
  void checkSession();
  await unlocked();
  return true;
}

/**
 * Картинку и видео браузер грузит сам, мимо fetch, и причины отказа не знает. true — виноват был замок, его уже отперли:
 * файл можно просить снова.
 */
export async function lockedOut(): Promise<boolean> {
  await checkSession();
  if (!isLocked()) return false;
  await unlocked();
  return true;
}

/** Доступ выключен отсюда: страницы входа больше нет, поэтому эта остаётся и говорит, что случилось. */
export function closed(title: string, text: string, tell = true): void {
  if (leaving || !AWAY) return;
  leaving = true;
  stop();
  if (tell) channel?.postMessage({ title, text });
  const box = document.createElement("div");
  box.className = "empty away-closed";
  box.setAttribute("role", "status");
  const b = document.createElement("b");
  b.textContent = title;
  box.append(b, text);
  document.body.replaceChildren(box);
  bare();
  wipe();
}
function wipe() {
  // Страница ещё живёт секунду-другую: дописать черновик в пустое хранилище она уже не должна
  Storage.prototype.setItem = () => undefined;
  for (const s of ["localStorage", "sessionStorage"] as const)
    try {
      window[s].clear();
    } catch {
      // хранилище браузера закрыто: и писать в него было нечего
    }
}

/**
 * Действие, которое кончает и этот вход: выключить доступ, выйти везде, отключить это устройство. Ядро рвёт поток раньше,
 * чем приходит ответ, и без паузы страница ушла бы сама, не туда. then — уход: сразу после ответа, не дожидаясь отказов.
 */
export async function finish(act: () => Promise<void>, then: () => void): Promise<void> {
  if (!AWAY) return act();
  finishing = true;
  try {
    await act();
  } catch (e) {
    finishing = false;
    // Ответ мог потеряться, а вход — кончиться
    void checkSession();
    throw e;
  }
  finishing = false;
  then();
}

let checking: Promise<void> | null = null;
/** Поток событий отказа не показывает: где вход, спрашивает отдельный запрос. Нет связи — остаёмся на экране. */
export function checkSession(): Promise<void> {
  // Действие, которое кончает вход, решает само, куда уйти, — но запертый экран без ответа остался бы закрытым
  if (!AWAY || leaving || (finishing && !isLocked())) return Promise.resolve();
  return (checking ??= where().finally(() => (checking = null)));
}
async function where(): Promise<void> {
  try {
    const r = await plain("/auth/state", { cache: "no-store" });
    const { state, by }: { state?: EntryState; by?: "password" } = r.ok ? await r.json() : {};
    if (state === "in") uncover();
    else if (state === "locked") shut(by ?? "finger");
    else if (state === "out") leave();
    else if (state === "waits") hold();
    else unsure();
  } catch {
    // нет связи с домом: об этом говорит полоса, а под замком — его экран
    unsure();
  }
}

/** «Выйти»: сессия кончается на домашнем компьютере, здесь стирается всё. Нет связи — исключение: выход не состоялся. */
export async function logout(): Promise<void> {
  const r = await plain("/auth/logout", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  if (!r.ok) throw new Error("Выйти не получилось: попробуй ещё раз");
  leave();
}

/** Отпечаток или Face ID на это самое действие: ответ — заголовок x-jarvis-proof. */
async function prove(o: Challenge): Promise<string> {
  const answer = await finger(o);
  if (!answer) throw new Error("Не подтверждено отпечатком или Face ID: ничего не изменилось");
  return base64(new TextEncoder().encode(JSON.stringify(answer)));
}

/**
 * Издалека: 401 уводит на вход, 423 закрывает экран и повторяет запрос, когда отперли, 428 спрашивает отпечаток и повторяет.
 * Вход кончился — запросов больше нет ни одного: ответа ждать нечего, и повторы экранов на этом замирают. Зовётся один раз,
 * до первого запроса панели.
 */
export function watchAway(): void {
  if (!AWAY) return;
  const send: typeof fetch = async (input, init) => {
    for (;;) {
      if (isLocked()) await unlocked();
      if (leaving) return new Promise<never>(() => undefined);
      const r = await plain(input, init);
      const state = r.status === 423 ? ((await r.clone().json().catch(() => null)) as { state?: EntryState } | null)?.state : undefined;
      if (!(await refused(r.status, state))) return r;
    }
  };
  window.fetch = async (input, init) => {
    const r = await send(input, init);
    if (r.status !== 428) return r;
    const ask = ((await r.clone().json().catch(() => null)) as { confirm?: Challenge } | null)?.confirm;
    if (!ask) return r;
    const headers = new Headers(init?.headers);
    headers.set("x-jarvis-proof", await prove(ask));
    return send(input, { ...init, headers });
  };
  watchLock({ check: () => void checkSession(), out: leave });
  channel?.addEventListener("message", ({ data }: MessageEvent<"out" | "waits" | { title: string; text: string }>) => (data === "out" ? leave(false) : data === "waits" ? hold(false) : closed(data.title, data.text, false)));
  // «Назад» после выхода достала бы из памяти браузера прежний экран
  addEventListener("pageshow", (e) => e.persisted && (leaving ? location.reload() : void checkSession()));
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && void checkSession());
}
