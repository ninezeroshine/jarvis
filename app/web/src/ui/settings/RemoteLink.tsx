// Настройка связи: способ, сервер, домен, программа, включение. Кто и как входит — RemoteDevices.tsx. Шаги первой настройки
// (WayStep, AddressStep) и строки готовой связи собирает Remote.tsx.
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useEffect, useRef, useState, type SubmitEvent, type ReactNode } from "react";
import { AWAY } from "../../lib/away.ts";
import { chooseWay, installProgram, openAt, saveLink, saveName, serverSetup, turnOff, turnOn } from "../../lib/remote.ts";
import type { RemoteView } from "../../lib/types.ts";
import { Row, Sure, type Step } from "./RemoteParts.tsx";
import { RowStatus, useRowAct } from "./save.tsx";

type Tone = "lime" | "amber" | "coral" | "plain";

/** Что с доступом сейчас — одной фразой. */
function stateOf(v: RemoteView): { tone: Tone; text: string } {
  const { stage, said } = v.tunnel;
  if (v.problem && stage !== "caddy" && stage !== "app") return { tone: "coral", text: v.problem };
  if (v.on && v.origin?.startsWith("http:")) return { tone: "lime", text: `Открыт на этом компьютере: ${v.origin}` };
  switch (stage) {
    case "off":
      return { tone: "plain", text: "Выключен: снаружи Jarvis не открыть" };
    case "server":
      return { tone: "amber", text: "Включён, но сервер ещё не указан" };
    case "caddy":
      return { tone: "amber", text: said ?? "Включён, но не хватает программы связи" };
    case "key":
      return { tone: "amber", text: "Включён, но сервер ещё не знает этот компьютер: выполни на нём команду из настроек" };
    case "dns":
      return { tone: "amber", text: said ?? "Сервер на связи, жду записи у домена" };
    case "cert":
      return { tone: "amber", text: said ?? "Имя ведёт на сервер, получаю сертификат: обычно до минуты" };
    case "app":
      return { tone: "amber", text: "Жду Tailscale: на этом компьютере его нет" };
    case "consent":
      return { tone: "amber", text: "Tailscale просит согласие открыть адрес в интернет" };
    case "login":
    case "busy":
    case "name":
      return { tone: "amber", text: said ?? "Tailscale ждёт тебя" };
    case "up":
      return { tone: "lime", text: "Работает: панель открывается с подключённых устройств" };
    case "connecting":
      return { tone: "amber", text: said ? `${said}. Пробую снова` : v.via === "funnel" ? "Соединяюсь с Tailscale" : "Соединяюсь с сервером" };
  }
}

export function State({ v }: { v: RemoteView }) {
  const { tone, text } = stateOf(v);
  return (
    <span className="rem-state" role="status">
      <span className={`dot ${tone === "plain" ? "" : `dot-${tone}`}`} /> {text}
    </span>
  );
}

const OFF = { wait: "Выключаю…", ok: "Выключен. На телефоне потом войди и включи уведомления заново", fail: "Не выключился" };
const ON = { wait: "Включаю…", ok: "Включён", fail: "Не включился" };

/** Включение: у настроенной связи. */
export function Main({ v }: { v: RemoteView }) {
  const { said, act: run, busy } = useRowAct();
  const needs = !v.origin ? "сначала адрес" : v.via === "server" && !v.program.ready && !v.origin.startsWith("http:") ? "сначала программа" : null;
  const off = () => void run(turnOff, OFF);
  return (
    <Row title="Доступ" said={said} about={<State v={v} />}>
      {AWAY ? (
        <Sure label="Выключить" ask="Выключить? Включить можно только дома" onGo={off} busy={busy} />
      ) : (
        <button type="button" className={`switch-btn ${v.on ? "is-on" : ""}`} aria-pressed={v.on} aria-label="Доступ издалека" disabled={busy || (!!needs && !v.on)} onClick={() => (v.on ? off() : void run(turnOn, ON))}>
          <span className="switch-track">
            <i />
          </span>
          <span>{v.on ? "вкл" : (needs ?? "выкл")}</span>
        </button>
      )}
    </Row>
  );
}

/** Первая настройка: где мы. Выключить можно и посреди неё. */
export function Progress({ v, title }: { v: RemoteView; title: string }) {
  const { said, act: run, busy } = useRowAct();
  return (
    <Row title={title} about={<State v={v} />} said={said}>
      {v.on && (
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(turnOff, OFF)}>
          Выключить
        </button>
      )}
    </Row>
  );
}

// ---------- Способ связи ----------

const PICK = { wait: "Готовлю…", ok: "", fail: "Не получилось" };

/** Первый шаг: чем телефон доходит до компьютера, а для своего сервера — и сам сервер. */
export function WayStep({ v, step }: { v: RemoteView; step: Step }) {
  const { said, act: run, busy } = useRowAct();
  const [again, setAgain] = useState(false);
  const pick = (via: "server" | "funnel") => void run(() => chooseWay(via, {}), PICK).then(() => setAgain(false));
  if (!v.via || again)
    return (
      <Row title="Как телефон доберётся до этого компьютера" step={{ ...step, state: "now" }} said={said} wide>
        <div className="rem-ways">
          <section className="rem-way" aria-label="Tailscale">
            <h4 className="set-name">Через Tailscale</h4>
            <p className="set-about">Без сервера и домена. Поставишь бесплатную программу и войдёшь в неё, остальное Jarvis сделает сам.</p>
            <p className="set-about faint">Имя этого компьютера попадёт в публичный журнал сертификатов. Скорость ограничена: большие файлы идут дольше. С другим VPN на этом компьютере Tailscale может не ужиться.</p>
            <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => pick("funnel")}>
              Подключить через Tailscale
            </button>
          </section>
          <section className="rem-way" aria-label="Свой сервер">
            <h4 className="set-name">Через свой сервер</h4>
            <p className="set-about">Нужны сервер с Linux и свой домен. Jarvis даст одну команду для сервера и две записи для домена.</p>
            <p className="set-about faint">Порт 443 на сервере должен быть свободен. Сервер видит только зашифрованный поток.</p>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => pick("server")}>
              Подключить через сервер
            </button>
          </section>
        </div>
      </Row>
    );
  const other = (
    <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAgain(true)}>
      Другой способ
    </button>
  );
  if (v.via === "funnel")
    return (
      <Row title="Способ — Tailscale" step={step}>
        {other}
      </Row>
    );
  if (!v.server)
    return (
      <Row title="Подготовь сервер" step={step} wide about="Скопируй команду, вставь её в терминал сервера и нажми Enter. Если порт 443 занят, она остановится, ничего не изменив, и скажет почему.">
        <ServerCommand primary />
        <LinkForm />
        {other}
      </Row>
    );
  return <Server v={v} step={step} extra={other} />;
}

/** Готовая связь: какой способ работает и как его сменить. */
export function Way({ v }: { v: RemoteView }) {
  const { said, act: run, busy } = useRowAct();
  const now = v.via === "funnel", n = v.devices.length;
  return (
    <Row
      title={now ? "Способ — Tailscale" : "Способ — свой сервер"}
      said={said}
      about={now ? "Со своим сервером и доменом быстрее, но их надо завести." : "Tailscale обходится без сервера и домена, но он медленнее, и имя компьютера попадёт в публичный журнал сертификатов."}
    >
      <Sure
        label={now ? "Перейти на свой сервер" : "Перейти на Tailscale"}
        ask={n ? `Перейти? Отключатся все устройства: ${n}` : "Перейти? Адрес станет другим"}
        busy={busy}
        className="btn btn-ghost btn-sm"
        onGo={() => void run(() => chooseWay(now ? "server" : "funnel", { forget: true }), PICK)}
      />
    </Row>
  );
}

// ---------- Свой сервер ----------

/** Положить в буфер; не дал браузер — вернуть false, тогда текст показывают целиком. */
const toClipboard = (text: string) => Promise.resolve(navigator.clipboard?.writeText(text)).then(() => !!navigator.clipboard, () => false);

/** Команда для сервера: в буфер одной кнопкой, а что она делает — по просьбе. */
function ServerCommand({ primary }: { primary?: boolean }) {
  const { said, act: run, busy } = useRowAct();
  const [setup, setSetup] = useState<{ script: string; paste: string } | null>(null);
  const [copied, setCopied] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const load = async () => {
    const s = setup ?? (await serverSetup());
    setSetup(s);
    return s;
  };
  return (
    <div className="rem-form">
      <button type="button" className={`btn btn-sm ${primary ? "btn-primary" : ""}`} disabled={busy} onClick={() => void run(async () => setCopied(await toClipboard((await load()).paste)), PICK)}>
        {copied ? <Check size={12} /> : <Copy size={12} />} Скопировать команду
      </button>
      <button type="button" className="btn btn-ghost btn-sm" disabled={busy} aria-expanded={open} onClick={() => void run(async () => (await load(), setOpen(!open)), PICK)}>
        {open ? "Скрыть" : "Что она делает"}
      </button>
      {copied !== null && (
        <span className={copied ? "lime" : "amber"} role="status">
          {copied ? "Скопировано: вставь в терминал сервера" : "Браузер не дал скопировать: выдели текст ниже"}
        </span>
      )}
      {copied === false && setup && <textarea className="rem-script" readOnly rows={6} value={setup.paste} aria-label="Команда для сервера" onFocus={(e) => e.target.select()} />}
      {open && setup && (
        <pre className="rem-script" tabIndex={0} aria-label="Текст скрипта для сервера">
          {setup.script}
        </pre>
      )}
      <RowStatus said={said} />
    </div>
  );
}

function LinkForm() {
  const { said, act: run, busy } = useRowAct();
  const [text, setText] = useState("");
  return (
    <form className="rem-form" onSubmit={(e) => (e.preventDefault(), void run(() => saveLink(text), { wait: "Сохраняю…", ok: "Сохранено", fail: "Не сохранилось" }))}>
      <input className="set-input" value={text} onChange={(e) => setText(e.target.value)} placeholder="Строка, которую сервер напечатал в конце" aria-label="Строка от сервера" autoCapitalize="none" autoComplete="off" spellCheck={false} />
      <button type="submit" className="btn btn-sm" disabled={busy || !text.trim()}>
        Дальше
      </button>
      <RowStatus said={said} />
    </form>
  );
}

/**
 * Одно значение: видно само, а поле — по «Изменить» или пока его нет. cost — что пропадёт при замене и как назвать
 * кнопку: тогда «Сохранить» сначала спрашивает отдельным шагом, и только он передаёт в onSave согласие. first — чем
 * заполнить поле, extra — кнопка рядом с «Изменить».
 */
function Value({ title, about, value, placeholder, onSave, cost, step, first, extra }: { title: string; about?: ReactNode; value: string | null; placeholder: string; onSave: (v: string, agreed: boolean) => Promise<void>; cost?: { text: string; go: string }; step?: Step; first?: ReactNode; extra?: ReactNode }) {
  const { said, act: run, busy } = useRowAct();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState(false);
  const [text, setText] = useState("");
  const editing = open || !value;
  const save = async (agreed: boolean) => {
    const ok = await run(async () => (await onSave(text, agreed), true), { wait: "Сохраняю…", ok: "Сохранено", fail: "Не сохранилось" });
    setAsking(false);
    if (!ok) return;
    setOpen(false);
    setText("");
  };
  const submit = (e: SubmitEvent) => {
    e.preventDefault();
    if (cost && value) setAsking(true);
    else void save(false);
  };
  return (
    <Row title={title} about={about} said={said} wide={editing} step={step}>
      {editing && first}
      {asking && cost ? (
        <div className="rem-form" role="group" aria-label={title}>
          <p className="set-about amber rem-line" role="alert">
            Новый адрес — <b className="rem-value">{text.trim()}</b>. {cost.text}
          </p>
          <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={() => void save(true)}>
            {cost.go}
          </button>
          <button type="button" className="btn btn-ghost btn-sm" disabled={busy} autoFocus onClick={() => setAsking(false)}>
            Не менять
          </button>
        </div>
      ) : editing ? (
        <form className="rem-form" onSubmit={submit}>
          <input className="set-input" value={text} onChange={(e) => setText(e.target.value)} placeholder={placeholder} aria-label={title} autoFocus={open} autoCapitalize="none" autoComplete="off" spellCheck={false} />
          <button type="submit" className="btn btn-sm" disabled={busy || !text.trim()}>
            Сохранить
          </button>
          {open && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(false)}>
              Отмена
            </button>
          )}
        </form>
      ) : (
        <>
          {!step && <b className="rem-value">{value}</b>}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setText("");
              setOpen(true);
            }}
          >
            Изменить
          </button>
          {extra}
        </>
      )}
    </Row>
  );
}

export function Server({ v, step, extra }: { v: RemoteView; step?: Step; extra?: ReactNode }) {
  return (
    <Value
      title={step ? "Способ — свой сервер" : "Сервер связи"}
      about={step ? v.server : "Через него телефон находит этот компьютер. Содержимого он не видит: оно зашифровано."}
      value={v.server}
      placeholder="Строка, которую сервер напечатал в конце"
      onSave={saveLink}
      step={step}
      first={<ServerCommand />}
      extra={extra}
    />
  );
}

export function Name({ v }: { v: RemoteView }) {
  const bound = v.devices.filter((d) => d.kind === "passkey" && !d.waits).length;
  if (v.via === "funnel")
    return (
      <Row title="Адрес панели" about="Его дал Tailscale: это имя компьютера в твоей сети Tailscale. К нему привязаны устройства.">
        <b className="rem-value">{v.origin}</b>
      </Row>
    );
  return (
    <Value
      title="Адрес панели"
      about="Имя сайта, которое ты открываешь на телефоне. К нему привязаны устройства."
      value={v.origin}
      placeholder="https://имя.домен"
      onSave={saveName}
      cost={bound ? { text: `Подключённые устройства привязаны к прежнему и отключатся все (сейчас ${bound}): каждое придётся подключать заново кодом с этого экрана.`, go: "Сменить и отключить устройства" } : undefined}
    />
  );
}

// ---------- Программа связи ----------

const mb = (n: number) => Math.round(n / 1e6);

/** Ход установки, причина сбоя и кнопка. Ставит само ядро. */
function Install({ v, label }: { v: RemoteView; label: string }) {
  const { said, act: run, busy } = useRowAct();
  const { going, problem } = v.program;
  if (going)
    return (
      <div className="rem-load">
        <progress max={going.total || undefined} value={going.total ? going.got : undefined} aria-label="Установка программы связи" />
        <span className="num">{going.total > 0 && going.got === going.total ? "Проверяю и ставлю…" : going.total ? `Скачиваю: ${mb(going.got)} из ${mb(going.total)} МБ` : "Скачиваю…"}</span>
      </div>
    );
  return (
    <>
      {problem && (
        <span className="amber" role="alert">
          Не установилась. {problem}.
        </span>
      )}
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void run(installProgram, { wait: "Начинаю…", ok: "", fail: "Не началось" })}>
        {problem ? "Повторить установку" : label}
      </button>
      <RowStatus said={said} />
    </>
  );
}

/** Программа связи не стоит, не та или отстала. Всё в порядке — строки нет. */
export function Program({ v }: { v: RemoteView }) {
  const { ready, version, latest } = v.program;
  return (
    <Row
      title={!ready ? "Нет программы связи" : version ? "Программа связи устарела" : "Программа связи не та"}
      about={
        !ready ? "Она шифрует всё, что идёт между телефоном и этим компьютером. Jarvis сам скачает её (18 МБ), проверит и поставит."
          : version ? `Стоит ${version}, есть ${latest}. При замене связь оборвётся на несколько секунд.`
            : "На диске не та программа, что ставил Jarvis, и он её не запускает."
      }
    >
      <Install v={v} label={ready ? "Заменить программу связи" : "Установить программу связи"} />
    </Row>
  );
}

// ---------- Домен ----------

function CopyValue({ what, value }: { what: string; value: string }) {
  const [state, setState] = useState<boolean | null>(null);
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const copy = async () => {
    setState(await toClipboard(value));
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState(null), 2600);
  };
  return (
    <span className="rem-copy">
      <code>{value}</code>
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => void copy()} aria-label={`Скопировать: ${what}`}>
        {state ? <Check size={12} /> : <Copy size={12} />} {state === false ? "Выдели вручную" : state ? "Скопировано" : "Скопировать"}
      </button>
      <span className="sr-only" aria-live="polite">
        {state ? "Скопировано" : ""}
      </span>
    </span>
  );
}

const SEEN = {
  here: ["chip-lime", "на месте"], ok: ["chip-lime", "на месте"], none: ["", "ещё нет"], elsewhere: ["chip-amber", "ведёт не туда"], extra: ["chip-amber", "есть лишняя"], unknown: ["", "проверить не вышло"], wait: ["", "проверяю"],
} as const;

/** Две записи домена: что внести и что из этого уже видно. */
function Records({ v }: { v: RemoteView }) {
  const { dns, caa } = v, name = v.origin ? new URL(v.origin).hostname : "";
  const row = (type: string, about: string, value: string | null, state: keyof typeof SEEN, blank: string) => (
    <li className="rem-rec">
      <div className="rem-rec-head">
        <b>{type}</b> <span className={`chip ${SEEN[state][0]}`}>{SEEN[state][1]}</span>
        <span className="faint">{about}</span>
      </div>
      <dl>
        <dt>Имя</dt>
        <dd>
          <CopyValue what={`имя записи ${type}`} value={name} />
        </dd>
        <dt>Значение</dt>
        <dd>{value ? <CopyValue what={`значение записи ${type}`} value={value} /> : <span className="faint">{blank}</span>}</dd>
      </dl>
    </li>
  );
  return (
    <ul className="rem-recs">
      {row("A", "ведёт имя на твой сервер", dns?.ip ?? null, dns?.a ?? "wait", "внешний адрес твоего сервера")}
      {row("CAA", "флаг 0, тег issue: сертификат на это имя получит только этот компьютер", caa, dns?.caa ?? "wait", "появится через несколько секунд")}
    </ul>
  );
}

/** Записи домена у готовой связи: предупреждение, если защита не действует; «проверить не вышло» — не авария. */
export function Domain({ v }: { v: RemoteView }) {
  const { dns } = v;
  if (!dns) return null;
  const warn =
    dns.a === "elsewhere" ? `Имя теперь ведёт на ${dns.now}, а не на твой сервер: верни запись A.`
      : dns.a === "none" ? "Записи A больше нет: с телефона панель не откроется."
        : dns.caa === "none" ? "Нет записи CAA: сертификат на это имя сможет получить и тот, кто взломает сервер. Внеси её у домена."
          : dns.caa === "extra" ? "У имени есть лишняя запись CAA, и защита не действует: оставь одну, ту, что ниже."
            : null;
  return (
    <Row title="Записи домена" wide about={warn ? <span className="amber">{warn}</span> : dns.a === "unknown" || dns.caa === "unknown" ? "Проверить их сейчас не вышло. Связи это не мешает, Jarvis посмотрит снова через час." : dns.a === null ? "Проверяю." : "Обе на месте."}>
      <details className="rem-more" open={!!warn}>
        <summary>Показать записи</summary>
        <Records v={v} />
      </details>
    </Row>
  );
}

/** Второй шаг: адрес. У своего сервера — домен и его записи, у Tailscale — программа и вход. */
export function AddressStep({ v, step }: { v: RemoteView; step: Step }) {
  if (step.state === "done")
    return (
      <Row title={v.on ? "Адрес работает" : "Адрес готов, доступ выключен"} about={v.origin} step={step}>
        {!v.on && <TurnOn />}
      </Row>
    );
  if (v.via === "funnel") return <TailscaleStep v={v} step={step} />;
  return <DomainStep v={v} step={step} />;
}

function TurnOn() {
  const { said, act: run, busy } = useRowAct();
  return (
    <>
      <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void run(turnOn, ON)}>
        Включить доступ
      </button>
      <RowStatus said={said} />
    </>
  );
}

function DomainStep({ v, step }: { v: RemoteView; step: Step }) {
  const { said, act: run, busy } = useRowAct();
  const [text, setText] = useState("");
  const [again, setAgain] = useState(false);
  const { ready, going } = v.program;
  if (!v.origin || again || step.state === "later")
    return (
      <Row title={v.via ? "Подключи домен" : "Открой адрес"} step={step} said={said} wide about="Придумай имя для панели на своём домене, например jarvis.твой-домен.ru. По нему ты откроешь её на телефоне.">
        <form
          className="rem-form"
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () => (await openAt(text), setAgain(false)), { wait: "Включаю…", ok: "", fail: "Не получилось" });
          }}
        >
          <input className="set-input" value={text} onChange={(e) => setText(e.target.value)} placeholder="jarvis.твой-домен.ru" aria-label="Имя панели" autoFocus={again} autoCapitalize="none" autoComplete="off" spellCheck={false} />
          <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !ready || !text.trim()}>
            Дальше
          </button>
          {again && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAgain(false)}>
              Отмена
            </button>
          )}
        </form>
        {!ready && (
          <div className="rem-form">
            <span className="set-about rem-line">{going ? "Ставлю программу связи" : "Нужна программа связи"}: она шифрует всё, что идёт между телефоном и этим компьютером.</span>
            <Install v={v} label="Установить программу связи" />
          </div>
        )}
      </Row>
    );
  const other = (
    <button type="button" className="btn btn-ghost btn-sm" onClick={() => (setText(""), setAgain(true))}>
      Другое имя
    </button>
  );
  if (!v.on)
    return (
      <Row title="Включи доступ" step={step} about={v.origin}>
        {v.program.ready ? <TurnOn /> : <Install v={v} label="Установить программу связи" />}
        {other}
      </Row>
    );
  return (
    <Row title="Внеси две записи у домена" step={step} wide about="На сайте, где куплен домен, открой раздел DNS и добавь их. Дальше Jarvis сам: увидит записи и получит сертификат, обычно за несколько минут.">
      <Records v={v} />
      <p className="set-about">В Cloudflare у записи A выключи оранжевое облако (DNS only).</p>
      {other}
    </Row>
  );
}

/** Что сделать, чтобы Tailscale открыл адрес. Следующее ядро замечает само. Без step — у готовой связи, которая споткнулась. */
function TailscaleStep({ v, step }: { v: RemoteView; step?: Step }) {
  const { said, act: run, busy } = useRowAct();
  const { stage, url } = v.tunnel;
  const open = (label: string) =>
    url && (
      <a className="btn btn-sm btn-primary" href={url} target="_blank" rel="noopener noreferrer">
        {label} <ArrowUpRight size={12} />
      </a>
    );
  const [title, about, go]: [string, string, ReactNode] =
    stage === "app" ? ["Поставь Tailscale", "Скачай его, установи и войди: годится аккаунт Google, Microsoft или Apple. Jarvis заметит это сам.", open("Скачать Tailscale")]
      : stage === "login" ? ["Войди в Tailscale", "Нажми на его значок возле часов и выбери вход. Jarvis заметит это сам.", open("Открыть вход")]
        : stage === "consent" ? ["Разреши адрес в интернете", "Tailscale просит согласие один раз: открой страницу и подтверди. Дальше Jarvis сам.", open("Открыть страницу Tailscale")]
          : stage === "busy" ? ["Порт 443 в Tailscale занят", "Его держит другая настройка Serve или Funnel на этом компьютере. Освободи порт, и связь поднимется сама.", null]
            : stage === "name" ? ["Имя компьютера сменилось", v.tunnel.said ?? "", <Sure key="name" label="Взять новое имя" ask="Взять? Телефоны придётся подключить заново" busy={busy} onGo={() => void run(() => chooseWay("funnel", { again: true, forget: true }), PICK)} />]
              : stage === "cert" ? ["Адрес открывается", `${v.origin}. В первый раз он появляется в интернете до десяти минут.`, null]
                : stage !== "off" ? ["Tailscale соединяется", v.tunnel.said ?? "Обычно это несколько секунд.", open("Открыть страницу Tailscale")]
                  : v.origin ? ["Включи доступ", v.origin, <TurnOn key="on" />]
                    : [
                        "Поставь Tailscale и войди в него",
                        "Jarvis перестал ждать. Нажми, когда всё будет готово, и он продолжит.",
                        <button key="go" type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void run(() => chooseWay("funnel"), PICK)}>
                          Продолжить
                        </button>,
                      ];
  return (
    <Row title={step?.state === "later" ? "Открой адрес" : title} step={step} about={about} said={said}>
      {go}
    </Row>
  );
}

/** Готовая связь через Tailscale ждёт человека: что сделать. */
export function Tailscale({ v }: { v: RemoteView }) {
  return ["app", "login", "consent", "busy", "name"].includes(v.tunnel.stage) ? <TailscaleStep v={v} /> : null;
}
