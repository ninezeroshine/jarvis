// Карточка подписки: одна и та же в настройках и на первом запуске. Состояние, тариф и версию ядро спрашивает у самой
// программы служебными вызовами, модель не вызывается. Названия — от ядра, новая программа появляется здесь сама.
import { ChevronDown, Gauge, LogIn, RefreshCw } from "lucide-react";
import { EFFORTS } from "../../../../core/effort.ts";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { EngineInfo, EngineStatus, ModelOption, RoleView, Settings } from "../../lib/types.ts";
import { act, post, refreshModels, type SettingsPatch } from "../../lib/control.ts";
import { AWAY } from "../../lib/away.ts";
import { ABOVE_WEEKLY, aboveAsks } from "../../lib/derive.ts";
import { ago, duration, plural } from "../../lib/format.ts";
import { STEPS, currentMain, engineState, isReady, movesTalk, offWarning, planWord, setupSays, steps, type SetupSaid } from "../../lib/settings.ts";
import { SENIOR, useLeadRun } from "../../lib/leads.ts";
import { announce, probeEngineLimits, probeLimits, useStore } from "../../lib/store.ts";
import { TickMeter } from "../meters.tsx";
import { SelectMenu, useNow } from "../primitives.tsx";
import { SubMark, shortLeft, useOwnName, useSubscriptions } from "../SubscriptionFuel.tsx";
import { Command } from "./Copy.tsx";
import { useNames } from "./names.ts";
import { RowStatus, reason, useRowSave } from "./save.tsx";

const NO_ROLES: RoleView[] = [];

/** Что ядро знает о программе: вход, тариф, версия. Пока человек входит в браузере, переспрашивает раз в 3 с. */
function useEngine(e: EngineInfo, name: string) {
  const { id, on } = e;
  const asks = !!e.card;
  const [st, setSt] = useState<EngineStatus | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<"read" | "login" | "cancel" | null>(asks ? "read" : null);
  const [url, setUrl] = useState<string | null>(null);
  const turn = useRef(0);
  const pending = st?.login.pending === true;
  const wasPending = useRef(false);

  /** quiet — опрос во время входа: кнопки не гаснут. */
  const read = useCallback(
    async (quiet = false) => {
      const my = ++turn.current;
      if (!quiet) setBusy("read");
      try {
        const r = await fetch(`/api/engines/${encodeURIComponent(id)}/status`, { headers: { "x-jarvis": "1" } });
        const j = (await r.json().catch(() => ({}))) as EngineStatus & { error?: string };
        if (!r.ok) throw new Error(j.error ?? `ошибка ${r.status}`);
        if (my !== turn.current) return;
        setSt(j);
        setErr(null);
      } catch (x) {
        if (my !== turn.current) return;
        // Прежний ответ о входе больше не факт: карточка показывает причину, а не вчерашнюю готовность
        setSt(null);
        setErr(reason(x));
      } finally {
        if (my === turn.current && !quiet) setBusy(null);
      }
    },
    [id],
  );

  useEffect(() => {
    if (asks) void read();
  }, [asks, on, read]);
  useEffect(() => {
    if (!pending) return;
    const t = setInterval(() => void read(true), 3000);
    return () => clearInterval(t);
  }, [pending, read]);
  // Вход закончился: сказать об этом вслух — карточка могла быть вне экрана, пока человек был в браузере
  useEffect(() => {
    if (wasPending.current && !pending && st) {
      if (isReady(st)) {
        announce({ tone: "lime", title: `${name}: вход выполнен`, detail: st.account?.email ?? undefined });
        // Список моделей программа отдаёт только вошедшему: без перечитывания их не было бы в окнах запуска
        void refreshModels();
      } else if (st.login.error) announce({ tone: "coral", title: `${name}: вход не удался`, detail: st.login.error });
    }
    wasPending.current = pending;
  }, [pending, st, name]);

  const signIn = async () => {
    setBusy("login");
    const r = await act(() => post<{ url: string }>(`/api/engines/${encodeURIComponent(id)}/login`, {}), `${name}: вход не начат`);
    setBusy(null);
    if (!r) return;
    setUrl(r.url);
    window.open(r.url, "_blank", "noopener,noreferrer");
    void read(true);
  };
  const cancel = async () => {
    setBusy("cancel");
    await act(() => post(`/api/engines/${encodeURIComponent(id)}/login/cancel`, {}), `${name}: вход не отменён`);
    setBusy(null);
    setUrl(null);
    void read();
  };
  return { st, err, busy, url, pending, read, signIn, cancel };
}

interface Strip {
  key: string;
  label: string;
  used: number;
  resetsAt: number | null;
  guard: number | null;
}
const WINDOW_WORDS: Record<string, string> = { "5h": "5 часов", weekly: "неделя" };

/** Окна лимита: живые замеры из снимка, а нет их — то, что сама программа сказала вместе со входом. */
function useStrips(id: string, st: EngineStatus | null, now: number): Strip[] {
  const limits = useStore((s) => s.snap?.limits);
  const live = (useSubscriptions(limits, now).find((x) => x.id === id)?.windows ?? [])
    .filter((w) => w.state === "live")
    .map((w): Strip => ({ key: w.key, label: w.group ? `${w.group} · ${w.label}` : w.label, used: w.pct, resetsAt: w.resetsAt, guard: w.guard }));
  if (live.length) return live;
  const many = new Set(st?.windows.map((w) => w.group)).size > 1;
  return (st?.windows ?? []).map((w) => {
    const label = WINDOW_WORDS[w.window] ?? w.window;
    return { key: `${w.group}\n${w.window}`, label: many ? `${w.group} · ${label}` : label, used: w.usedPct, resetsAt: w.resetsAt, guard: null };
  });
}

function LimitStrips({ strips, now }: { strips: Strip[]; now: number }) {
  return (
    // Полоска, порог на ней и число — об одном: сколько израсходовано, как в «Лимитах подписок» на главном экране
    <ul className="sub-wins" aria-label="Расход лимита">
      {strips.map((w) => (
        <li key={w.key}>
          <span className="sub-win-label clip">{w.label}</span>
          <TickMeter used={w.used} pace={null} guard={w.guard} ticks={30} small />
          <span className={w.guard !== null && w.used >= w.guard ? "coral" : ""}>израсходовано {Math.round(w.used)}%</span>
          <span className="faint">{w.resetsAt && w.resetsAt > now ? <span data-tip={`Обновится через ${duration(w.resetsAt - now)}`}>{shortLeft(w.resetsAt - now)}</span> : ""}</span>
        </li>
      ))}
    </ul>
  );
}

const TIER_LABEL = { top: "Старшая", mid: "Рабочая", low: "Лёгкая" } as const;
const NO_TIER = "-";

/** Порог лимита этой подписки: у первой программы он общий недельный, у остальных — свой или общий для программ. */
function guardOf(e: EngineInfo, name: string, s: Settings): { pct: number; patch: (n: number) => Partial<SettingsPatch>; about: string } {
  if (e.limited === false)
    return { pct: s.limitGuardPct, patch: (limitGuardPct) => ({ limitGuardPct }), about: `Израсходовано больше — ${ABOVE_WEEKLY}` };
  const about = `Израсходовано больше — ${aboveAsks(name)}. Твои запуски порог не ограничивает`;
  if (e.guardPct !== undefined) return { pct: e.guardPct, patch: (n) => ({ engineGuards: { [e.id]: n } }), about };
  return { pct: s.engineGuardPct ?? 95, patch: (engineGuardPct) => ({ engineGuardPct }), about: `${about}. Порог общий для подписок, у которых нет своего` };
}

interface Ctx {
  s: Settings;
  models: readonly ModelOption[];
  onSaved?: (s: Settings) => void;
}
/** Первый запуск: вместо выключателя — отметка, а состояние уходит наверх, чтобы страница знала, кто готов. */
export interface SetupPick {
  picked: boolean;
  /** Отметку можно сменить (setupMay). */
  may: boolean;
  onPick: (on: boolean) => void;
  onState: (id: string, said: SetupSaid) => void;
}

export function SubscriptionCard({ e, c, setup }: { e: EngineInfo; c: Ctx; setup?: SetupPick }) {
  const names = useNames(c.s);
  const name = names[e.id] ?? e.title;
  const roles = useStore((s) => s.snap?.roles) ?? NO_ROLES;
  const probing = useStore((s) => (e.limited === false ? s.snap?.limits?.probe.running : s.snap?.limits?.engines?.find((x) => x.engine === e.id)?.probe.running)) ?? false;
  const now = useNow(30e3);
  const eng = useEngine(e, name);
  const { st, busy, pending } = eng;
  const row = useRowSave(c.onSaved);
  const [asking, setAsking] = useState<string | null>(null);
  const [switching, setSwitching] = useState(false);
  const titleId = useId();
  const sw = useRef<HTMLButtonElement>(null);
  const state = engineState(e, st, eng.err);
  const { ready, checking, answered } = setupSays(e, st, eng.err);
  const onState = setup?.onState;
  useEffect(() => onState?.(e.id, { ready, checking, answered }), [onState, e.id, ready, checking, answered]);

  const ownName = useOwnName();
  const strips = useStrips(e.id, st, now);
  const several = (c.s.engineList ?? []).filter((x) => x.on).length > 1;
  const main = several && currentMain(c.s, c.models) === e.id;
  // Джарвис на «Авто» перейдёт на новую основную вместе с ролями: его разговор другая программа не продолжит
  const talk = useLeadRun(SENIOR)?.model;
  const moves = !c.s.roles?.lead.model && movesTalk("", talk, { ...c.s, mainEngine: e.id }, c.models);

  const keep = () => {
    setAsking(null);
    sw.current?.focus();
  };
  const turn = async (on: boolean) => {
    // Кнопка «Выключить» сейчас исчезнет вместе с вопросом: фокус остаётся на выключателе, о котором спрашивали
    if (asking) sw.current?.focus();
    setAsking(null);
    setSwitching(true);
    // Включение ждёт, пока программа отдаст список моделей: ответ строки говорит об этом
    const s = await row.save({ engines: { [e.id]: { on } } });
    setSwitching(false);
    if (s) void refreshModels(false);
  };
  const toggle = () => {
    if (switching) return;
    const warn = e.on ? offWarning(e.id, c.s, c.models, roles, names) : null;
    if (warn) setAsking(warn);
    else void turn(!e.on);
  };

  const again = (
    <button type="button" className="btn btn-ghost btn-sm" onClick={() => void eng.read()} disabled={busy !== null}>
      <RefreshCw size={12} className={busy === "read" ? "spin" : ""} /> Проверить ещё раз
    </button>
  );
  let help: ReactNode = null;
  if (pending)
    help = (
      <>
        {eng.url && (
          <a className="btn btn-sm" href={eng.url} target="_blank" rel="noopener noreferrer">
            Открыть страницу входа снова
          </a>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void eng.cancel()} disabled={busy !== null}>
          Отменить вход
        </button>
      </>
    );
  else if (state.need === "install")
    help = (
      <>
        {st?.setup && <Command text={st.setup.install} what="Как установить" />}
        {again}
        {/* Установщик дописывает себя в PATH, а у запущенного ядра он прежний */}
        <span className="faint">Поставил, а здесь не видно — перезапусти Jarvis</span>
      </>
    );
  else if (state.need === "login")
    // Вход открывает браузер домашнего компьютера: издалека его не закончить
    help = AWAY ? <span className="faint">Войти можно только с домашнего компьютера</span> : st?.setup?.login ? (
      <>
        <span className="faint">Войди в терминале:</span>
        <Command text={st.setup.login} what="Как войти" />
        {again}
      </>
    ) : (
      <>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => void eng.signIn()} disabled={busy !== null}>
          <LogIn size={12} /> {busy === "login" ? "Получаю ссылку…" : `Войти в ${name}`}
        </button>
        {again}
      </>
    );
  else if (state.need === "retry") help = again;

  const guard = guardOf(e, name, c.s);
  return (
    <section className={`sub-card ${!setup && !e.on ? "is-off" : ""}`} aria-labelledby={titleId} data-setting={`engine-${e.id}`}>
      <header className="sub-head">
        <SubMark id={e.id} name={name} />
        <div className="sub-title">
          <h3 id={titleId}>{name}</h3>
          <p className={`sub-state is-${state.tone}`} aria-live="polite">
            <span className={`dot ${state.tone === "plain" ? "" : `dot-${state.tone}`}`} /> {state.text}
          </p>
        </div>
        {setup ? (
          <label className="set-check">
            <input type="checkbox" checked={setup.picked} disabled={!setup.may} onChange={(x) => setup.onPick(x.target.checked)} />
            <span>Использовать</span>
          </label>
        ) : (
          <button ref={sw} type="button" className={`switch-btn ${e.on ? "is-on" : ""}`} onClick={toggle} aria-pressed={e.on} aria-busy={switching} aria-disabled={switching || undefined} aria-label={`Использовать ${name}`}>
            <span className="switch-track">
              <i />
            </span>
            <span>{switching ? "Переключаю…" : "Использовать"}</span>
          </button>
        )}
      </header>

      {help && <div className="sub-help">{help}</div>}
      {st?.login.error && !pending && <p className="sub-note coral">Вход не удался: {st.login.error}</p>}
      {st?.warning && <p className="sub-note amber">{st.warning}</p>}
      {asking && (
        <div className="sub-ask" role="group" aria-label={`Выключить ${name}?`} onKeyDown={(x) => x.key === "Escape" && keep()}>
          <p id={`${titleId}-why`}>{asking}</p>
          <button type="button" className="btn btn-sm" autoFocus aria-describedby={`${titleId}-why`} onClick={() => void turn(false)}>
            Выключить
          </button>
          <button type="button" className="btn btn-ghost btn-sm" onClick={keep}>
            Оставить
          </button>
        </div>
      )}
      {(setup ? ready : e.on) && strips.length > 0 && <LimitStrips strips={strips} now={now} />}

      {!setup && e.on && several && c.s.mainEngine !== undefined && (
        <div className="sub-main">
          {e.lead === false ? (
            <span className="faint">Разговор не ведёт, поэтому основной быть не может</span>
          ) : (
            <label className="set-check">
              <input type="radio" name="main-engine" checked={main} onChange={() => void row.save({ mainEngine: e.id })} />
              <span>Основная</span>
              <span className="faint">{main ? "на ней идёт всё, что стоит на «Авто»" : moves ? "разговор Джарвиса начнётся заново, с выжимкой прежнего" : ""}</span>
            </label>
          )}
        </div>
      )}
      <RowStatus said={row.said} />

      {!setup && e.on && (
        <details className="sub-more">
          <summary>
            Подробности <ChevronDown size={12} />
          </summary>
          <p className="faint">{e.about}</p>
          <dl>
            <dt>Порог лимита</dt>
            <dd>
              <SelectMenu
                value={String(guard.pct)}
                onChange={(v) => void row.save(guard.patch(Number(v)))}
                options={steps(STEPS.guard, guard.pct).map((n) => ({ value: String(n), label: `${n}%` }))}
                ariaLabel={`Порог лимита ${name}`}
                width={140}
              />
              <span className="faint">{guard.about}</span>
            </dd>
            {e.minEffort && <>
              <dt>Наименьший уровень мышления</dt>
              <dd>
                <SelectMenu
                  value={e.minEffort}
                  onChange={(v) => void row.save({ engineMinEffort: { [e.id]: v } }).then(s => { if (s) void refreshModels(false); })}
                  options={EFFORTS.map(value => ({ value, label: value }))}
                  ariaLabel={`Наименьший уровень мышления ${name}`}
                  width={140}
                />
                <span className="faint">Для всех ролей и субагентов. Если у модели нет такого уровня, берём ближайший выше или самый высокий обычный.</span>
              </dd>
            </>}
            {e.tiers &&
              (["top", "mid", "low"] as const).map((tier) => {
                const model = st?.tiers?.find((x) => x.tier === tier)?.model;
                return (
                  <div key={tier} className="sub-tier">
                    <dt>{TIER_LABEL[tier]} модель</dt>
                    <dd>
                      <SelectMenu
                        value={e.tiers!.picks[tier] ?? NO_TIER}
                        onChange={(v) => void row.save({ engineTiers: { [e.id]: { [tier]: v === NO_TIER ? null : v } } }).then((s) => {
                            if (!s) return;
                            void eng.read(true);
                            // Уровень теперь ведёт другая модель: подписи ссылок в окнах запуска берутся из списка моделей
                            void refreshModels();
                          })}
                        options={[...e.tiers!.families.map((f) => ({ value: f, label: planWord(f) })), { value: NO_TIER, label: "не назначена" }]}
                        ariaLabel={`${TIER_LABEL[tier]} модель ${name}`}
                        width={200}
                      />
                      {model && <span className="faint">сейчас {model}</span>}
                    </dd>
                  </div>
                );
              })}
            {st?.account?.email && (
              <>
                <dt>Вход</dt>
                <dd>{st.account.email}</dd>
              </>
            )}
            {st?.sandbox && (
              <>
                <dt>Песочница</dt>
                <dd className={st.sandbox.ready ? "" : "amber"}>{st.sandbox.text}</dd>
              </>
            )}
          </dl>
          <div className="sub-help">
            {st && (
              <span className="faint">
                {st.models.length > 0 && `${st.models.length} ${plural(st.models.length, ["модель", "модели", "моделей"])} в списке · `}проверено {ago(st.at, now)}
              </span>
            )}
            {e.card && state.need !== "retry" && again}
            <button type="button" className="btn btn-ghost btn-sm" disabled={probing} onClick={() => void (e.limited === false ? probeLimits(ownName) : probeEngineLimits(e.id, name))}>
              <Gauge size={12} /> {probing ? "Уточняю лимит…" : "Уточнить лимит"}
            </button>
          </div>
        </details>
      )}
    </section>
  );
}
