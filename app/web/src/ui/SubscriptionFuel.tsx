// Лимиты подписок включённых программ — по строке на окно.
// Компактный вид — правая колонка главного экрана, подробный — «Монитор»: там строку можно выбрать и посмотреть
// прибор целиком, прогноз, порог, модели группы и историю за три недели. Список подписок и окон — из снимка ядра.
import { ArrowUpRight, RefreshCw } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { EngineInfo, Limits } from "../lib/types.ts";
import { subscriptions, worstWindow, type FuelWindow, type Subscription } from "../lib/derive.ts";
import { ago, dayMonth, duration, hhmm, whenShort } from "../lib/format.ts";
import { useModels } from "../lib/control.ts";
import { probeLimits, useStore } from "../lib/store.ts";
import { href } from "../lib/router.ts";
import { TickMeter } from "./meters.tsx";
import { Rolling } from "./primitives.tsx";
import { alarmMarks } from "./AlarmChip.tsx";

/** Знак подписки по id программы: свой для известных, первая буква — для новой. */
export function SubMark({ id, name }: { id: string; name: string }) {
  const svg = (children: ReactNode) => (
    <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
      {children}
    </svg>
  );
  let mark: ReactNode;
  if (id === "claude")
    // восемь лучей из центра
    mark = svg([0, 45, 90, 135].map((a) => <line key={a} x1="12" y1="3.5" x2="12" y2="20.5" transform={`rotate(${a} 12 12)`} />));
  else if (id === "antigravity")
    // четырёхлучевая звезда
    mark = (
      <svg viewBox="0 0 24 24" width="14" height="14" aria-hidden fill="currentColor">
        <path d="M12 2.5c.6 5.2 4.3 8.9 9.5 9.5-5.2.6-8.9 4.3-9.5 9.5-.6-5.2-4.3-8.9-9.5-9.5 5.2-.6 8.9-4.3 9.5-9.5z" />
      </svg>
    );
  else if (id === "codex")
    // три переплетённых лепестка
    mark = svg([0, 60, 120].map((a) => <ellipse key={a} cx="12" cy="12" rx="4" ry="8.6" transform={`rotate(${a} 12 12)`} />));
  else mark = <span className="fs-mark-letter">{name.slice(0, 1).toUpperCase()}</span>;
  return <span className="fs-mark">{mark}</span>;
}

/** «2 д 4 ч», «3 ч 20 м», «40 мин»: срок до сброса в узкой колонке. */
export function shortLeft(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  if (d) return `${d} д ${h} ч`;
  if (h) return `${h} ч ${mm} м`;
  return `${mm} мин`;
}

/** Возраст замера в шапке подписки: «сейчас», «20 мин», «3 ч», «2 д». */
function shortAgo(t: number, now: number): string {
  const m = Math.max(0, Math.round((now - t) / 60000));
  if (m < 1) return "сейчас";
  if (m < 60) return `${m} мин`;
  if (m < 1440) return `${Math.round(m / 60)} ч`;
  return `${Math.round(m / 1440)} д`;
}

/** Тревога окна словами для строки сверху и подсказки. */
function alarmText(sub: Subscription, w: FuelWindow, now: number): string {
  const who = `${sub.name} · ${w.label}`;
  if (w.alarm === "over") return `${who}: ${Math.round(w.pct)}% — порог ${w.guard ?? 100}% пройден${w.resetsAt ? `, сброс через ${duration(w.resetsAt - now)}` : ""}`;
  if (w.alarm === "near") return `${who}: ${Math.round(w.pct)}% — порог ${w.guard ?? 100}% близко`;
  if (w.alarm === "fast" && w.runsOutAt) return `${who}: кончится ${whenShort(w.runsOutAt, now)}${w.resetsAt ? ` — за ${duration(w.resetsAt - w.runsOutAt)} до сброса` : ""}`;
  return `Ближе всех к краю — ${who}, ${Math.round(w.pct)}%${w.guard !== null ? ` из порога ${w.guard}%` : ""}`;
}

/** Пороги будильников ведущих на этом окне — из снимка будильников. */
function useWindowMarks(w: FuelWindow): number[] {
  const alarms = useStore((s) => s.snap?.alarms);
  return alarmMarks(alarms, w.key, w.models ?? []);
}

const TONE: Record<NonNullable<FuelWindow["alarm"]>, string> = { over: "coral", near: "coral", fast: "amber" };

/** Пороги подписки одной подписью: один — «порог 90%», разные — «пороги 95 / 80%». */
function guardsText(sub: Subscription): string | null {
  const gs = [...new Set(sub.windows.map((w) => w.guard).filter((g): g is number => g !== null))];
  return gs.length ? `порог ${gs.join("/")}%` : null;
}

function WindowRow({ sub, w, now, worst, selected, onPick }: { sub: Subscription; w: FuelWindow; now: number; worst: boolean; selected: boolean; onPick?: () => void }) {
  const tone = w.alarm ? TONE[w.alarm] : "";
  const marks = useWindowMarks(w);
  const tip = [
    w.hint,
    marks.length ? `Будильник ведущего на ${marks.join(" и ")}% — янтарная черта` : null,
    w.state === "live" && w.guard !== null ? `Порог ${w.guard}%: выше него ${w.above}` : null,
    w.state === "live" && w.runsOutAt ? `При нынешнем темпе кончится ${whenShort(w.runsOutAt, now)}` : null,
    w.at ? `Замер ${hhmm(w.at)} (${w.source})` : null,
  ]
    .filter(Boolean)
    .join(". ");
  const body =
    w.state === "missing" ? (
      <span className="fs-row-note muted">{sub.probe.running ? "замеряю…" : "не измерен — «Уточнить»"}</span>
    ) : w.state === "expired" ? (
      <span className="fs-row-note muted">окно сброшено · было {Math.round(w.pct)}%</span>
    ) : (
      <>
        <TickMeter used={w.pct} pace={w.pace} guard={w.guard} ticks={30} small marks={marks} />
        <span className={`fs-pct ${tone}`}>
          <Rolling value={String(Math.round(w.pct))} />
          <span className="fs-pct-unit">%</span>
        </span>
      </>
    );
  const reset = w.state === "live" && w.resetsAt ? (
    <span className="fs-reset" data-tip={`Сброс через ${duration(w.resetsAt - now)} · ${whenShort(w.resetsAt, now)}`} data-tip-end="">
      {shortLeft(w.resetsAt - now)}
    </span>
  ) : (
    <span className="fs-reset faint">{w.state === "live" ? "—" : ""}</span>
  );
  const cls = `fs-row${worst && w.alarm ? ` is-worst is-${w.alarm}` : ""}${selected ? " is-selected" : ""}${w.state !== "live" ? " is-quiet" : ""}`;
  const inner = (
    <>
      <span className={`fs-label ${worst && w.alarm ? tone : ""}`}>{w.label}</span>
      {body}
      {reset}
    </>
  );
  return onPick ? (
    <button type="button" className={cls} onClick={onPick} aria-pressed={selected} data-tip={tip}>
      {inner}
    </button>
  ) : (
    <div className={cls} data-tip={tip}>
      {inner}
    </div>
  );
}

function SubBlock({ sub, now, worstKey, selected, onPick }: { sub: Subscription; now: number; worstKey: string | null; selected: string | null; onPick?: (key: string) => void }) {
  const guards = guardsText(sub);
  const stale = sub.windows.some((w) => w.state === "live" && w.stale);
  let lastGroup: string | null = null;
  return (
    <div className="fs-sub">
      <div className="fs-sub-head">
        <SubMark id={sub.id} name={sub.name} />
        <span className="fs-name">{sub.name}</span>
        {sub.program !== sub.name && <span className="fs-program faint clip">{sub.program}</span>}
        <span className="fs-sub-meta" aria-live="polite">
          {sub.probe.running ? (
            <span className="lime">
              <RefreshCw size={11} className="spin" /> замеряю
            </span>
          ) : sub.at ? (
            <span className={stale ? "amber" : "faint"} data-tip={`Последний замер ${hhmm(sub.at)}, ${ago(sub.at, now)}`} data-tip-end="">
              {shortAgo(sub.at, now)}
            </span>
          ) : null}
          {guards && <span className="faint">{guards}</span>}
        </span>
      </div>
      {sub.windows.length ? (
        sub.windows.map((w) => {
          const caption = w.group && w.group !== lastGroup ? <div className="fs-group faint">{w.group}</div> : null;
          lastGroup = w.group;
          return (
            <div key={w.key} className="fs-row-wrap">
              {caption}
              <WindowRow sub={sub} w={w} now={now} worst={w.key === worstKey} selected={w.key === selected} onPick={onPick && w.state !== "missing" ? () => onPick(w.key) : undefined} />
            </div>
          );
        })
      ) : (
        <div className="fs-row is-quiet">
          <span className="fs-row-note muted">{sub.probe.running ? `замеряю лимит у ${sub.program}…` : sub.probe.lastError ? "замер не удался" : `лимит ${sub.program} ещё не измерен — «Уточнить»`}</span>
        </div>
      )}
      {sub.probe.lastError && !sub.probe.running && (
        <div className="fs-error coral clip" data-tip={sub.probe.lastError} data-tip-end="">
          {sub.probe.lastError}
        </div>
      )}
    </div>
  );
}

/** Подробно об одном окне: прибор целиком, прогноз, сброс, порог, модели и история. */
function WindowDetail({ sub, w, now }: { sub: Subscription; w: FuelWindow; now: number }) {
  const live = w.state === "live";
  const marks = useWindowMarks(w);
  return (
    <div className="fs-detail">
      <div className="fs-detail-head">
        <SubMark id={sub.id} name={sub.name} />
        <span className="fs-detail-title">
          {sub.name} · {w.group ? `${w.group} · ` : ""}
          {w.label}
        </span>
        {live && (
          <span className={`fs-detail-pct ${w.alarm ? TONE[w.alarm] : ""}`}>
            <Rolling value={String(Math.round(w.pct))} className="num" />
            <span className="faint">%</span>
          </span>
        )}
      </div>
      {live ? (
        <>
          <TickMeter used={w.pct} pace={w.pace} guard={w.guard} marks={marks} />
          <div className="fuel-scale faint">
            <span>0</span>
            {w.pace !== null && (
              <span style={{ left: `${Math.min(76, Math.max(22, w.pace))}%`, whiteSpace: "nowrap" }} className="fuel-pace-label">
                ровный темп
              </span>
            )}
            <span>100</span>
          </div>
          <p className="fuel-forecast">
            {w.runsOutAt && w.resetsAt ? (
              <>
                <span className="amber">Кончится {whenShort(w.runsOutAt, now)}</span> при нынешнем темпе — за {duration(w.resetsAt - w.runsOutAt)} до сброса.
              </>
            ) : w.atReset !== null ? (
              <>
                При нынешнем темпе хватит: к сбросу будет около <span className="num">{Math.min(100, w.atReset)}%</span>.
              </>
            ) : (
              <span className="muted">{w.resetsAt ? "Прогноза пока нет: окно началось недавно или ещё не тратилось." : "Прогноз появится, когда станет известно время сброса."}</span>
            )}
          </p>
        </>
      ) : (
        <p className="fuel-forecast muted">Окно уже сброшено, а замера после сброса ещё нет: нынешний процент неизвестен. Последний — {Math.round(w.pct)}%. Нажми «Уточнить».</p>
      )}
      <dl className="fs-facts">
        <dt>Сброс</dt>
        <dd>{w.resetsAt && live ? <>через <b className="num">{duration(w.resetsAt - now)}</b> <span className="faint">· {whenShort(w.resetsAt, now)}</span></> : <span className="faint">неизвестно</span>}</dd>
        <dt>Порог</dt>
        <dd>{w.guard !== null ? <>{w.guard}% <span className="faint">— выше него {w.above}</span></> : <span className="faint">не задан для этого окна</span>}</dd>
        {marks.length > 0 && (
          <>
            <dt>Будильник</dt>
            <dd>
              {marks.join(" / ")}% <span className="faint">— янтарная черта, поставил ведущий</span>
            </dd>
          </>
        )}
        <dt>Замер</dt>
        <dd className={w.stale ? "amber" : ""}>{w.at ? `${w.source} · ${ago(w.at, now)}, ${hhmm(w.at)}` : "—"}</dd>
        {w.models?.length === 0 && (
          <>
            <dt>Модели</dt>
            <dd className="faint">Для этой группы пока неизвестны</dd>
          </>
        )}
        {!!w.models?.length && (
          <>
            <dt>Модели</dt>
            <dd className="clip" data-tip={w.models.join(", ")}>
              {w.models.map((m) => m.split("/").pop()).join(", ")}
            </dd>
          </>
        )}
      </dl>
      <WindowHistory w={w} now={now} />
    </div>
  );
}

/** История окна за три недели ступеньками, со сбросами недельных окон и чертой порога. */
function WindowHistory({ w, now }: { w: FuelWindow; now: number }) {
  const span = 21 * 86400e3;
  const from = now - span;
  const pts = w.history.filter((h) => h.t >= from);
  if (pts.length < 2) return <p className="fs-history-empty faint">История появится после нескольких замеров.</p>;
  const x = (t: number) => ((t - from) / span) * 100;
  const y = (p: number) => 40 - (Math.min(100, p) / 100) * 36;
  // Ступеньки: процент держится до следующего замера
  let d = `M ${x(pts[0]!.t)} ${y(pts[0]!.pct)}`;
  for (let i = 1; i < pts.length; i++) d += ` H ${x(pts[i]!.t)} V ${y(pts[i]!.pct)}`;
  d += ` H ${x(now)}`;
  // Сбросы рисуются только у окон не короче суток: у пятичасового их было бы сто
  const resets = w.resetsAt && w.ms && w.ms >= 86400e3 ? Array.from({ length: Math.ceil(span / w.ms) + 1 }, (_, k) => w.resetsAt! - k * w.ms!).filter((t) => t > from && t < now) : [];
  return (
    <div className="fuel-history">
      <svg viewBox="0 0 100 42" preserveAspectRatio="none" aria-label={`${w.label}: процент за три недели`}>
        {resets.map((t) => (
          <line key={t} x1={x(t)} x2={x(t)} y1={2} y2={42} className="fh-reset" />
        ))}
        {w.guard !== null && <line x1={0} x2={100} y1={y(w.guard)} y2={y(w.guard)} className="fh-guard" vectorEffect="non-scaling-stroke" />}
        <path d={`${d} V 42 H ${x(pts[0]!.t)} Z`} className="fh-area" />
        <path d={d} className="fh-line" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="fuel-history-axis faint">
        <span>{dayMonth(from)}</span>
        <span>три недели</span>
        <span>сегодня</span>
      </div>
    </div>
  );
}

const NONE: readonly EngineInfo[] = [];
/** Имя своего недельного лимита старшей модели — из списка моделей ядра. */
export const useOwnName = () => useModels().find((m) => m.ownLimit)?.ownLimit ?? "старшая модель";

/** Лимиты включённых подписок из снимка: одни и те же у карточки и у строки состояния «Монитора». */
export function useSubscriptions(limits: Limits | null | undefined, now: number): Subscription[] {
  const programs = useStore((s) => s.snap?.settings?.engineList) ?? NONE;
  return subscriptions(limits, now, useOwnName(), programs);
}

/**
 * Карточка «Лимиты подписок». compact — правая колонка главного экрана: строки и ссылка на «Монитор»; иначе строки
 * выбираются, и под ними подробности выбранного окна (по умолчанию — ближайшего к краю).
 */
export function SubscriptionFuel({ limits, now, compact = false }: { limits: Limits | null | undefined; now: number; compact?: boolean }) {
  const ownName = useOwnName();
  const subs = useSubscriptions(limits, now);
  const loaded = useStore((s) => !!s.snap);
  const worst = worstWindow(subs);
  const [picked, setPicked] = useState<string | null>(null);
  const all = subs.flatMap((s) => s.windows.map((w) => ({ sub: s, win: w })));
  const current = compact ? null : (all.find((x) => x.win.key === picked && x.win.state !== "missing") ?? worst ?? all.find((x) => x.win.state !== "missing") ?? null);
  const probe = limits?.probe;
  const running = !!probe?.running || subs.some((s) => s.probe.running);
  return (
    <section className={`card fuel-subs${compact ? " is-compact" : ""}`}>
      <div className="card-head fs-head">
        <div className="card-title">Лимиты подписок</div>
        <button
          className="btn btn-ghost btn-sm"
          onClick={() => void probeLimits(ownName)}
          disabled={running || !subs.length}
          data-tip="Спрашиваю остаток лимита у каждой включённой программы; модель не вызывается. Программа не ответит — возможен один короткий запрос к её самой лёгкой модели"
          data-tip-end=""
        >
          <RefreshCw className={running ? "spin" : ""} size={13} />
          {running ? "Уточняю" : "Уточнить"}
        </button>
        {compact && (
          <a className="btn btn-ghost btn-sm fs-more" href={href.monitor()} aria-label="Лимиты подробно, на «Мониторе»" data-tip="Подробно по каждому окну: прогноз, порог, модели и история за три недели" data-tip-end="">
            <ArrowUpRight size={13} />
          </a>
        )}
      </div>
      {worst && (
        <p className={`fs-alarm ${worst.win.alarm ? TONE[worst.win.alarm] : "faint"}`} aria-live="polite">
          {alarmText(worst.sub, worst.win, now)}
        </p>
      )}
      {subs.length ? (
        <div className="fs-list">
          {subs.map((s) => (
            <SubBlock key={s.id} sub={s} now={now} worstKey={worst?.win.key ?? null} selected={current?.win.key ?? null} onPick={compact ? undefined : setPicked} />
          ))}
        </div>
      ) : loaded ? (
        <div className="empty">
          <b>Показывать нечего</b>
          Ни одна включённая программа не отдаёт лимит подписки.
          <a className="btn btn-sm" href={href.settings()}>
            Открыть настройки
          </a>
        </div>
      ) : (
        <div className="skel" style={{ height: 96 }} />
      )}
      {current && <WindowDetail sub={current.sub} w={current.win} now={now} />}
    </section>
  );
}
