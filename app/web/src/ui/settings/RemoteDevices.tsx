// Кто входит издалека: устройства, код для нового, запасной пароль, выход, журнал и строка острова о новом входе.
// Настройка связи — RemoteLink.tsx.
import { Check, Copy, Download, KeyRound, Plus, Smartphone } from "lucide-react";
import { useEffect, useState, type SubmitEvent } from "react";
import { AWAY, logout } from "../../lib/away.ts";
import { act } from "../../lib/control.ts";
import { deviceNews } from "../../../../core/news.ts";
import { ago, dayMonth, hhmm, whenShort } from "../../lib/format.ts";
import { acceptPassword, dropDevice, exitAll, itsMe, newCodes, newPassword, pair, type Pairing } from "../../lib/remote.ts";
import { href } from "../../lib/router.ts";
import type { RemoteDevice, RemoteView } from "../../lib/types.ts";
import { clock } from "../../lib/voice.ts";
import { useNow } from "../primitives.tsx";
import { Qr, Row, Sure, type Step } from "./RemoteParts.tsx";
import { RowStatus, useRowAct } from "./save.tsx";

const ITS_ME = { wait: "Запоминаю…", ok: "Запомнил", fail: "Не сохранилось" };
const DROP = { wait: "Отключаю…", ok: "Отключено", fail: "Не отключилось" };

export function DeviceRow({ d, now }: { d: RemoteDevice; now: number }) {
  const { said, act: run, busy } = useRowAct();
  const Icon = d.kind === "passkey" ? Smartphone : KeyRound;
  const drop = () => void run(() => dropDevice(d), DROP);
  return (
    <li className="set-row">
      <div className="set-text">
        <div className="set-name">
          <Icon size={15} className="faint" /> {d.name}
          {d.here && <span className="chip">это устройство</span>}
          {d.fresh && <span className="chip chip-amber">{d.waits ? "ждёт «Это я»" : d.strange ? "новый браузер" : "новое"}</span>}
        </div>
        <p className="set-about">
          {d.waits ? (
            `Попросилось ${whenShort(d.createdAt, now)}. Ничего не видит, пока ты не нажмёшь «Это я» на домашнем компьютере; через 15 минут уйдёт само`
          ) : (
            <>
              {d.strange && "Ключом этого устройства вошли из незнакомого браузера. "}
              {d.kind === "password" ? "Вход паролем" : `Подключено ${whenShort(d.createdAt, now)}`} · последний заход {ago(d.lastAt, now)}
              {!d.inside && " · сейчас не вошло"}
            </>
          )}
        </p>
      </div>
      <div className="set-controls">
        {d.fresh && !AWAY && (
          <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(() => itsMe(d.id), ITS_ME)}>
            Это я
          </button>
        )}
        {d.fresh ? (
          <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={drop}>
            Отключить
          </button>
        ) : (
          <Sure label="Отключить" ask={d.kind === "password" ? "Закончить этот вход?" : "Отключить? Вернуть — кодом из дома"} onGo={drop} busy={busy} className="btn btn-ghost btn-sm" />
        )}
      </div>
      <RowStatus said={said} />
    </li>
  );
}

export function Pair({ v, step }: { v: RemoteView; step?: Step }) {
  const { said, act: run, busy } = useRowAct();
  const [p, setP] = useState<(Pairing & { had: string[]; used?: boolean }) | null>(null);
  const now = useNow(1000);
  const left = p ? Math.ceil((p.until - now) / 1000) : 0;
  const added = p && v.devices.find((d) => d.kind === "passkey" && !p.had.includes(d.id));
  // Кодом воспользовались, а устройства уже нет: его отключили, или оно не дождалось. Начинаем с начала
  useEffect(() => {
    if (added) setP((x) => x && { ...x, used: true });
    else setP((x) => (x?.used ? null : x));
  }, [!added]);
  const start = () =>
    void run(
      async () => {
        const had = v.devices.map((d) => d.id);
        setP({ ...(await pair()), had });
      },
      { wait: "Готовлю код…", ok: "", fail: "Код не получен" },
    );
  const wait = !v.on ? "Сначала включи доступ" : null;
  if (added?.waits)
    return (
      <Row step={step} title={`${added.name} ждёт`} about="Это телефон, который сейчас у тебя в руках? Нажми «Это я», и панель откроется на нём сама. До этого он ничего не видит." said={said}>
        <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void run(() => itsMe(added.id), { ...ITS_ME, ok: "" })}>
          Это я
        </button>
        <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void run(() => dropDevice(added), DROP)}>
          Отключить
        </button>
      </Row>
    );
  if (!p || added)
    return (
      <Row
        step={step}
        title={added ? <>{!step && <Check size={15} className="lime" />} {added.name}: подключено</> : step ? "Подключи телефон" : "Добавить устройство"}
        about={added ? "Теперь оно открывает панель по отпечатку, Face ID или коду блокировки. Список — ниже." : "Телефон наводится на код с экрана и один раз подтверждает себя. Потом входит сам, по отпечатку или Face ID."}
        said={said}
      >
        <button type="button" className={`btn btn-sm ${step?.state === "now" ? "btn-primary" : ""}`} disabled={busy || !!wait} onClick={start}>
          <Plus size={13} /> {wait ?? (added ? "Ещё устройство" : step?.state === "now" ? "Показать код для телефона" : "Добавить")}
        </button>
      </Row>
    );
  const dead = left <= 0 || v.pairingUntil === null;
  return (
    <Row title={step ? "Подключи телефон" : "Добавить устройство"} step={step} wide>
      <div className="rem-pair">
        {dead ? (
          <p className="set-about rem-dead">Код больше не действует: {left <= 0 ? "прошло пять минут" : "его пять раз ввели неверно"}.</p>
        ) : (
          <Qr text={`${p.url}#add=${encodeURIComponent(p.code)}`} label={`QR-код для телефона. Код вручную: ${p.code}`} />
        )}
        <div className="rem-steps">
          {!dead && (
            <>
              <ol>
                <li>Наведи камеру телефона на код и открой ссылку.</li>
                <li>Нажми на нём «Подключить» и подтверди отпечатком или Face ID.</li>
                <li>Здесь, на компьютере, нажми «Это я»: до этого телефон ничего не покажет.</li>
              </ol>
              <p className="set-about">
                Камера не читает — открой на телефоне {p.url} и введи код вручную:
              </p>
              <b className="rem-code">{p.code.replace(/^(.{4})(?=.)/, "$1 ")}</b>
              <p className="faint">Действует ещё {clock(left)}. Никому его не показывай.</p>
            </>
          )}
          <div className="rem-acts">
            <button type="button" className="btn btn-sm" disabled={busy} onClick={start}>
              Новый код
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setP(null)}>
              Закрыть
            </button>
          </div>
          <RowStatus said={said} />
        </div>
      </div>
    </Row>
  );
}

// ---------- запасной вход ----------

function Codes({ codes, onDone }: { codes: string[]; onDone: () => void }) {
  const [copied, setCopied] = useState<"ok" | "bad" | null>(null);
  const text = `Одноразовые коды для входа в Jarvis, ${dayMonth(Date.now())}\n\n${codes.join("\n")}\n`;
  const save = () => {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([text], { type: "text/plain" }));
    a.download = "jarvis-codes.txt";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
  };
  return (
    <div className="set-row set-row-wide">
      <div className="set-text">
        <div className="set-name">Одноразовые коды</div>
        <p className="set-about">Запиши их сейчас: второй раз они не покажутся. Каждый заменяет код из приложения и годится один раз.</p>
      </div>
      <ul className="rem-codes">
        {codes.map((c) => (
          <li key={c}>{c}</li>
        ))}
      </ul>
      <div className="rem-acts">
        <button type="button" className="btn btn-sm" onClick={() => void navigator.clipboard.writeText(text).then(() => setCopied("ok"), () => setCopied("bad"))}>
          {copied === "ok" ? <Check size={12} /> : <Copy size={12} />} {copied === "ok" ? "Скопировано" : "Скопировать"}
        </button>
        <button type="button" className="btn btn-sm" onClick={save}>
          <Download size={12} /> Сохранить файлом
        </button>
        <button type="button" className="btn btn-primary btn-sm" onClick={onDone}>
          Записал
        </button>
        {copied === "bad" && <span className="amber" role="status">Браузер не дал скопировать: выдели коды вручную</span>}
      </div>
    </div>
  );
}

function PasswordSetup({ onDone, onClose }: { onDone: (codes: string[]) => void; onClose: () => void }) {
  const { said, act: run, busy } = useRowAct();
  const [password, setPassword] = useState("");
  const [app, setApp] = useState<{ secret: string; uri: string } | null>(null);
  const [code, setCode] = useState("");
  const first = async (e: SubmitEvent) => {
    e.preventDefault();
    const r = await run(() => newPassword(password), { wait: "Считаю…", ok: "", fail: "Пароль не принят" });
    if (r) setApp(r);
  };
  const second = async (e: SubmitEvent) => {
    e.preventDefault();
    const codes = await run(() => acceptPassword(code), { wait: "Проверяю…", ok: "", fail: "Не вышло" });
    if (codes) onDone(codes);
  };
  return (
    <div className="set-row set-row-wide">
      <div className="set-text">
        <div className="set-name">{app ? "Приложение с кодами" : "Новый пароль"}</div>
        <p className="set-about">
          {app
            ? "Открой на телефоне приложение с кодами (Google Authenticator, Яндекс Ключ или «Пароли» на iPhone), отсканируй код и впиши шесть цифр."
            : "Не короче 12 знаков. Лучше фраза из нескольких слов, которой ты больше нигде не пользуешься."}
        </p>
      </div>
      {app ? (
        <div className="rem-pair">
          <Qr text={app.uri} label="QR-код для приложения с кодами" />
          <form className="rem-steps" onSubmit={(e) => void second(e)}>
            <p className="set-about">Не сканируется — впиши в приложение этот секрет:</p>
            <code className="rem-secret">{app.secret.replace(/(.{4})(?=.)/g, "$1 ")}</code>
            <div className="rem-form">
              <input className="set-input" value={code} onChange={(e) => setCode(e.target.value)} inputMode="numeric" autoComplete="one-time-code" maxLength={8} placeholder="Шесть цифр" aria-label="Код из приложения" autoFocus />
              <button type="submit" className="btn btn-primary btn-sm" disabled={busy || code.replace(/\D/g, "").length !== 6}>
                Проверить
              </button>
              <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
                Отмена
              </button>
            </div>
          </form>
        </div>
      ) : (
        <form className="rem-form" onSubmit={(e) => void first(e)}>
          <input name="username" autoComplete="username" value="Jarvis" readOnly hidden />
          <input className="set-input" type="password" value={password} onChange={(e) => setPassword(e.target.value)} autoComplete="new-password" maxLength={200} placeholder="Пароль" aria-label="Новый пароль" autoFocus />
          <button type="submit" className="btn btn-primary btn-sm" disabled={busy || [...password].length < 12}>
            Дальше
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose}>
            Отмена
          </button>
        </form>
      )}
      <RowStatus said={said} />
    </div>
  );
}

export function Password({ v }: { v: RemoteView }) {
  const { said, act: run, busy } = useRowAct();
  const [setup, setSetup] = useState(false);
  const [codes, setCodes] = useState<string[] | null>(null);
  if (codes) return <Codes codes={codes} onDone={() => setCodes(null)} />;
  if (setup)
    return (
      <PasswordSetup
        onClose={() => setSetup(false)}
        onDone={(c) => {
          setSetup(false);
          setCodes(c);
        }}
      />
    );
  const left = v.password?.codesLeft ?? 0;
  return (
    <Row
      title="Пароль на запас"
      said={said}
      about={
        <>
          {v.password ? `Задан, входит вместе с кодом из приложения. Одноразовых кодов осталось: ${left}.` : "Пригодится, если телефона под рукой нет. Входит только вместе с кодом из приложения или одноразовым кодом."}
          {v.closedUntil && <span className="amber"> Вход паролем закрыт до {hhmm(v.closedUntil)}: было слишком много ошибок.</span>}
        </>
      }
    >
      {v.password && (
        <Sure label="Новые коды" ask="Прежние перестанут работать. Выдать?" busy={busy} onGo={() => void run(async () => setCodes(await newCodes()), { wait: "Готовлю…", ok: "", fail: "Коды не выданы" })} />
      )}
      <button type="button" className="btn btn-sm" disabled={!v.origin} onClick={() => setSetup(true)}>
        {v.password ? "Сменить пароль" : v.origin ? "Задать пароль" : "Сначала адрес"}
      </button>
    </Row>
  );
}

// ---------- выход и журнал ----------

export function Exit({ v }: { v: RemoteView }) {
  const all = useRowAct(), one = useRowAct();
  const inside = v.devices.filter((d) => d.inside).length;
  return (
    <>
      {AWAY && (
        <Row title="Выйти с этого устройства" about="Черновики и настройки, сохранённые в этом браузере, сотрутся. Вернуться можно по отпечатку или Face ID." said={one.said}>
          <button type="button" className="btn btn-sm" disabled={one.busy} onClick={() => void one.act(logout, { wait: "Выхожу…", ok: "", fail: "Не вышло" })}>
            Выйти
          </button>
        </Row>
      )}
      <Row title="Выйти везде" about="Все входы закончатся сразу. Подключённые устройства останутся и войдут снова по отпечатку: чужое нужно отключить." said={all.said}>
        <Sure label="Выйти везде" ask={AWAY ? "Выйти везде, и здесь тоже?" : "Закончить все входы?"} busy={all.busy || !inside} onGo={() => void all.act(exitAll, { wait: "Выхожу…", ok: "Все входы закончены", fail: "Не вышло" })} />
      </Row>
    </>
  );
}

export function Log({ log, now }: { log: RemoteView["log"]; now: number }) {
  return (
    <details className="rem-log">
      <summary>Журнал входов</summary>
      {log.length ? (
        <ul>
          {log.map((l, i) => (
            <li key={`${l.t}-${i}`}>
              <span className="faint num">
                {whenShort(l.t, now)}
              </span>
              <span className={/^отказ|закрыт/.test(l.what) ? "amber" : undefined}>
                {l.what[0]!.toUpperCase() + l.what.slice(1)}
                {l.name && <span className="faint"> · {l.name}</span>}
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="faint">Пока пусто: здесь появятся входы, отказы и подключённые устройства.</p>
      )}
    </details>
  );
}

/** Строка острова: стоит, пока владелец не скажет «это я» (только дома) или не отключит. */
export function DeviceNotice({ d }: { d: RemoteDevice }) {
  const [busy, setBusy] = useState(false);
  const { title, body } = deviceNews(d);
  const run = (fn: () => Promise<void>, fail: string) => async () => {
    setBusy(true);
    await act(fn, fail);
    setBusy(false);
  };
  return (
    <div className="island-row tone-amber" role="alert">
      <span className="dot dot-amber" />
      <a className="island-ann-title clip" href={href.settings("remote")}>
        {title}
      </a>
      <span className="muted clip island-wide">{body}</span>
      <button type="button" className="btn btn-sm btn-danger island-act" disabled={busy} onClick={() => void run(() => dropDevice(d), "Не отключилось")()}>
        Отключить
      </button>
      {!AWAY && (
        <button type="button" className="btn btn-sm island-me" disabled={busy} onClick={() => void run(() => itsMe(d.id), "Не сохранилось")()}>
          Это я
        </button>
      )}
    </div>
  );
}
