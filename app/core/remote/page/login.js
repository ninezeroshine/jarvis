// Страница входа издалека: passkey, подключение устройства по коду и ожидание «Это я», пароль с кодом. Сюда же приходит
// запертый вход, когда панель открывают заново: телефон выгрузил вкладку, или коснулись уведомления. Кто вошёл, решает
// ядро (core/remote/).
"use strict";
const $ = (id) => document.getElementById(id);
const said = $("said");
const views = ["enter", "add", "password", "waits"].map($);

function say(text, bad = false) {
  said.textContent = text;
  said.classList.toggle("bad", bad);
}
function go(id) {
  for (const v of views) v.hidden = v.id !== id;
  say("");
  // В форме ответ стоит над кнопкой: под ней его закрыла бы клавиатура телефона
  if ($(id).matches("form")) $(id).querySelector(".main").before(said);
  else document.querySelector("main").append(said);
  $(id).querySelector("h1[tabindex], input:not([hidden]), button")?.focus();
}
for (const b of document.querySelectorAll("[data-go]")) b.addEventListener("click", () => go(b.dataset.go));

/** Адрес внутри панели (#/r/…) переживает вход. */
const inside = () => location.replace(`/${location.hash}`);

async function ask(path, body) {
  let r;
  try {
    r = await fetch(`/auth/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body ?? {}) });
  } catch {
    throw new Error("Нет связи с домашним компьютером. Проверь интернет и попробуй ещё раз");
  }
  const out = await r.json().catch(() => null);
  if (!r.ok) throw new Error(out?.error ?? "Домашний компьютер не отвечает: возможно, он выключен или спит");
  return out;
}

// parseRequestOptionsFromJSON и toJSON есть не во всех нынешних браузерах телефонов, поэтому вручную
const bytes = (s) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
const text = (b) => btoa(String.fromCharCode(...new Uint8Array(b))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const ids = (list) => (list ?? []).map((c) => ({ ...c, id: bytes(c.id) }));
const wrap = (c, response) => ({ id: c.id, rawId: text(c.rawId), type: c.type, clientExtensionResults: c.getClientExtensionResults(), response });

/** Прежний вход этого браузера ещё есть, но заперт. Отсюда его не отпирают, а входят заново: новый вход встаёт на его место. */
let held = false;

async function enter() {
  const o = await ask("passkey/options");
  const c = await navigator.credentials.get({ publicKey: { ...o, challenge: bytes(o.challenge), allowCredentials: ids(o.allowCredentials) } });
  const r = c.response;
  await ask("passkey", {
    response: wrap(c, {
      clientDataJSON: text(r.clientDataJSON), authenticatorData: text(r.authenticatorData), signature: text(r.signature),
      ...(r.userHandle?.byteLength ? { userHandle: text(r.userHandle) } : {}),
    }),
  });
}

async function add(f) {
  const o = await ask("register/options", { code: f.get("code") });
  const c = await navigator.credentials.create({ publicKey: { ...o, challenge: bytes(o.challenge), user: { ...o.user, id: bytes(o.user.id) }, excludeCredentials: ids(o.excludeCredentials) } });
  const r = c.response;
  await ask("register", { name: f.get("name"), response: wrap(c, { clientDataJSON: text(r.clientDataJSON), attestationObject: text(r.attestationObject), transports: r.getTransports?.() ?? [] }) });
}

const phone = () => /iPhone|iPad|Android|Windows|Macintosh|Linux/.exec(navigator.userAgent)?.[0].replace("Macintosh", "Mac") ?? "";

/** Почему не вышло — словами владельца. Отмену и «ключа здесь нет» браузер не различает. */
function reason(e, adding) {
  if (held && e.name === "NotAllowedError") return "Не подтвердилось. Нажми «Войти» и попробуй ещё раз";
  if (e.name === "NotAllowedError") return adding ? "Подключение отменено. Код ещё действует: попробуй снова" : "Вход отменён, или это устройство ещё не подключено. Первый раз нажми «Подключить это устройство»";
  if (e.name === "InvalidStateError") return "Это устройство уже подключено: вернись назад и нажми «Войти»";
  if (e.name === "SecurityError" || e.name === "NotSupportedError") return "Этот браузер не умеет входить отпечатком на этом адресе. Войди паролем";
  return e.message;
}

const buttons = document.querySelectorAll("button");
const freeze = (on) => {
  for (const b of buttons) b.disabled = on || (!window.PublicKeyCredential && (b.id === "passkey" || b.dataset.go === "add"));
};
let busy = false;
/** then — что показать после удачи; по умолчанию панель. */
async function run(act, wait, { adding = false, then } = {}) {
  if (busy) return;
  busy = true;
  freeze(true);
  say(wait);
  try {
    await act();
    if (then) {
      freeze(false);
      then();
    } else {
      say("Готово, открываю панель");
      inside();
    }
  } catch (e) {
    say(reason(e, adding), true);
    freeze(false);
    // Пока вход стоял запертым, его могли отключить с другого устройства
    if (held) void look();
  } finally {
    busy = false;
  }
}

/** Устройство подключено, но дома ещё не нажали «Это я»: ждём, пока впустят, откажут или выйдет время. */
let waiting = false, next = 0;
function expect(name) {
  $("mine").textContent = name;
  if (!waiting) go("waits");
  waiting = true;
  clearTimeout(next);
  next = setTimeout(look, 2500);
}
/** Предлагаем то же, чем вошли. Запрос отпечатка открывается сам: человек пришёл сюда за панелью. */
function lock(by) {
  held = true;
  const view = $(by === "password" ? "password" : "enter"), [title, note] = view.querySelectorAll("h1, p");
  title.textContent = by === "password" ? "Введи пароль и код" : "Приложи палец";
  note.textContent = "Прошёл час без действий, и Jarvis заперся. Недописанное сообщение на месте.";
  if (by !== "password") view.querySelector("[data-go=add]").hidden = true;
  go(view.id);
  if (by !== "password" && window.PublicKeyCredential) run(enter, "Жду подтверждения на устройстве");
}
function wipe() {
  for (const k of ["localStorage", "sessionStorage"])
    try {
      window[k].clear();
    } catch {
      // хранилище закрыто браузером
    }
}
/** Где этот вход сейчас. Данные прошлого входа стираются, только когда он кончился: ждущий и запертый ещё откроются. */
async function look() {
  clearTimeout(next);
  let s;
  try {
    s = await (await fetch("/auth/state", { cache: "no-store" })).json();
  } catch {
    say("Нет связи с домашним компьютером", true);
    if (waiting) next = setTimeout(look, 2500);
    return;
  }
  if (s.state === "in") return inside();
  if (s.state === "waits") {
    if (waiting && !busy) say("");
    return expect(s.name);
  }
  if (s.state === "locked") return held ? undefined : lock(s.by ?? "passkey");
  if (s.state !== "out") return;
  wipe();
  if (held) return location.reload();
  if (!waiting) return;
  waiting = false;
  go("enter");
  say("Дома это устройство отключили, или прошло 15 минут. Возьми на компьютере новый код", true);
}

$("passkey").addEventListener("click", () => run(enter, "Жду подтверждения на устройстве"));
$("add").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData(e.target);
  run(() => add(f), "Подключаю устройство", { adding: true, then: () => expect(f.get("name")) });
});
$("cancel").addEventListener("click", () => run(() => ask("logout"), "Отменяю", {
  then() {
    waiting = false;
    clearTimeout(next);
    go("enter");
  },
}));
$("password").addEventListener("submit", (e) => {
  e.preventDefault();
  const f = new FormData(e.target), form = e.target;
  run(() => ask("password", { password: f.get("password"), code: f.get("code"), name: phone() || "Браузер" }).catch((err) => {
    // Код одноразовый: второй раз его не отправляем
    form.elements.code.value = "";
    throw err;
  }), "Проверяю");
});

// Код с QR приходит после решётки: на сервер он с адресом не уходит, а из истории браузера стирается сразу
function fromQr() {
  const code = /^#add=([\w-]{4,40})$/.exec(location.hash)?.[1];
  if (!code) return;
  history.replaceState(null, "", "/auth/");
  $("add").elements.code.value = code;
  if (window.PublicKeyCredential && !waiting) go("add");
}
$("add").elements.name.value = phone();
fromQr();
// Страница входа уже была открыта, и ссылка с QR сменила в ней только решётку
addEventListener("hashchange", fromQr);
if (!window.PublicKeyCredential) {
  freeze(false);
  say("Этот браузер не умеет входить отпечатком. Войди паролем", true);
}
// Уже вошёл, если перешёл по ссылке с другого сайта и браузер не показал cookie первому запросу. Или ждёт «Это я» с прошлого раза
void look();
// Телефон гасил экран: таймеры стояли
document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && waiting && void look());
// Коснулись уведомления, а открыта эта страница: после входа панель откроется на его месте
if (navigator.serviceWorker) navigator.serviceWorker.onmessage = ({ data }) => /^#\//.test(data?.href) && history.replaceState(null, "", `/auth/${data.href}`);
