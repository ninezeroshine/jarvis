// Мостик: кто ждёт, кто работает, сколько топлива, где я был.
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpRight, Check, ChevronDown, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import type { Live, MachineView, ProjectSummary, RunView, Snapshot, TaskLine } from "../lib/types.ts";
import { SENIOR, activityGrid, desktopLink, leadName, leadOf, liveGroups, sessionWindow, worstWindow } from "../lib/derive.ts";
import { showLead, useLeads } from "../lib/leads.ts";
import { addTask, completeTask, sendFromField } from "../lib/control.ts";
import { ease } from "../ui/primitives.tsx";
import { ago, dayMonth, hhmm, num, plural, whenShort } from "../lib/format.ts";
import { href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { ContextBar, Weeks } from "../ui/meters.tsx";
import { Reveal, SwapText, useNow } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";
import { SubscriptionFuel, useSubscriptions } from "../ui/SubscriptionFuel.tsx";
import { MenuButton, menuProps } from "../ui/ContextMenu.tsx";
import { PauseHeavyButton } from "../ui/PauseHeavy.tsx";

const PULSE_WINDOW = 20 * 60e3;

export function Bridge() {
  const snap = useStore((s) => s.snap);
  const now = useNow(1000);
  const worst = worstWindow(useSubscriptions(snap?.limits, now));
  if (!snap) return <BridgeSkeleton />;
  const groups = liveGroups(snap.live, now, snap.runs);
  return (
    <div className="page bridge">
      <Reveal>
        <Headline groups={groups} worst={worst} />
      </Reveal>
      <div className="grid">
        <Reveal i={1} className="span-8">
          <PulseCard live={snap.live} projects={snap.projects} rhythm={snap.rhythm} now={now} />
        </Reveal>
        <Reveal i={2} className="span-4">
          <SubscriptionFuel limits={snap.limits} now={now} />
        </Reveal>
        <Reveal i={3} className="span-4">
          <TurnCard waiting={groups.waiting} decisions={groups.decisions} resting={groups.resting.length} snap={snap} now={now} />
        </Reveal>
        <Reveal i={4} className="span-4">
          <TasksCard tasks={snap.tasks} projects={snap.projects} />
        </Reveal>
        <Reveal i={5} className="span-4">
          <RecentCard projects={snap.projects} now={now} />
        </Reveal>
        {snap.machine && (
          <Reveal i={6} className="span-12">
            <MachineCard m={snap.machine} />
          </Reveal>
        )}
        <Reveal i={7} className="span-12">
          <ActivityCard snap={snap} now={now} />
        </Reveal>
      </div>
    </div>
  );
}

/** worst — окно лимита ближе всех к краю среди включённых подписок, то же, что в карточке «Лимиты подписок». */
function Headline({ groups, worst }: { groups: ReturnType<typeof liveGroups>; worst: ReturnType<typeof worstWindow> }) {
  const w = groups.working.length, q = groups.waiting.length + groups.decisions.length;
  return (
    <h1 className="headline">
      {w ? (
        <>
          <span className="lime num">{w}</span> {plural(w, ["агент работает", "агента работают", "агентов работают"])}
        </>
      ) : (
        <span className="muted">Агенты отдыхают</span>
      )}
      <span className="headline-sep">·</span>
      {q ? (
        <>
          <span className="amber num">{q}</span> {plural(q, ["ждёт", "ждут", "ждут"])} твоего ответа
        </>
      ) : (
        <span className="muted">никто не ждёт ответа</span>
      )}
      {worst && (
        <>
          <span className="headline-sep">·</span>
          {worst.sub.name}, {worst.win.label} <span className="num">{Math.round(worst.win.pct)}%</span>
          {worst.win.resetsAt && <span className="muted">, сброс {whenShort(worst.win.resetsAt)}</span>}
        </>
      )}
    </h1>
  );
}

// ---------- Дорожки пульса ----------

function PulseCard({ live, projects, rhythm, now }: { live: Live[]; projects: ProjectSummary[]; rhythm: Snapshot["rhythm"]; now: number }) {
  const lanes = live.filter((l) => l.state === "working" || l.pulses.some((p) => now - p.t < PULSE_WINDOW));
  const pname = (id: string) => projects.find((p) => p.id === id)?.name ?? "—";
  const runs = useStore((s) => s.snap?.runs);
  const leads = useLeads();
  // У SDK-сессий в реестре служебное имя — показываем название запуска из панели.
  const laneName = (l: Live) => {
    const r = l.runId ? runs?.find((x) => x.id === l.runId) : undefined;
    return r ? (r.kind === "jarvis" ? `${leadName(leadOf(r), leads)} · панель` : r.title) : (l.name ?? l.title ?? "Сессия");
  };
  const last = [...live].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0))[0];
  return (
    <section className="card pulse-card">
      <div className="card-head">
        <div className="card-title">
          Пульс
          <span className="card-meta">последние 20 минут</span>
        </div>
        <div className="pulse-legend">
          <span><i className="lg-reply" />ответ</span>
          <span><i className="lg-tool" />инструмент</span>
          <span><i className="lg-prompt" />ты</span>
        </div>
      </div>
      <div className="pulse-scale" aria-hidden>
        {["−20", "−15", "−10", "−5", "сейчас"].map((t, i) => (
          <span key={t} style={{ left: `${i * 25}%` }}>{t}</span>
        ))}
      </div>
      {lanes.length === 0 ? (
        <div className="pulse-quiet">
          <div className="pulse-flat" />
          <p>
            <b>Тихо.</b> За 20 минут агенты ничего не делали.
            {last?.lastAt && (
              <span className="muted">
                {" "}Последнее событие — «{last.name ?? last.title ?? "сессия"}», {ago(last.lastAt, now)}.
              </span>
            )}
          </p>
        </div>
      ) : (
        <div className="lanes">
          {lanes.map((l) => (
            <a key={l.sessionId} className="lane" href={l.runId ? href.run(l.runId) : href.session(l.sessionId)}>
              <div className="lane-label">
                <span className="lane-project faint clip">{pname(l.project)}</span>
                <span className="lane-name clip">{laneName(l)}</span>
                <span className="lane-doing">
                  <span className={`dot ${l.state === "working" ? "dot-lime is-live" : "dot-amber"}`} />
                  <SwapText className="muted" text={l.state === "working" ? (l.doing ?? "думает…") : `ход завершён ${ago(l.lastAt ?? l.since, now)}`} />
                </span>
              </div>
              <div className="lane-track">
                {[25, 50, 75].map((x) => (
                  <span key={x} className="lane-grid" style={{ left: `${x}%` }} />
                ))}
                {l.pulses
                  .filter((p) => now - p.t < PULSE_WINDOW)
                  .map((p) => (
                    <span key={`${p.t}-${p.k}-${p.label}`} className={`tick tick-${p.k}`} style={{ left: `${(1 - (now - p.t) / PULSE_WINDOW) * 100}%` }} data-tip={`${hhmm(p.t)} · ${p.label}`} />
                  ))}
                <span className={`lane-now ${l.state === "working" ? "is-working" : ""}`} />
              </div>
            </a>
          ))}
        </div>
      )}
      <Rhythm rhythm={rhythm} now={now} />
    </section>
  );
}

/** Ритм дня: ответы модели по часам; призрачные столбики — вчера в тот же час. */
function Rhythm({ rhythm, now }: { rhythm: Snapshot["rhythm"]; now: number }) {
  const hour = new Date(now).getHours();
  const max = Math.max(1, ...rhythm.today, ...rhythm.yesterday);
  const total = rhythm.today.reduce((a, b) => a + b, 0);
  const yTotal = rhythm.yesterday.slice(0, hour + 1).reduce((a, b) => a + b, 0);
  return (
    <div className="rhythm">
      <div className="rhythm-head">
        <span className="card-title">Сегодня по часам</span>
        <span className="card-meta num">
          {num(total)} {plural(total, ["ответ", "ответа", "ответов"])}
          <span className="faint"> · вчера к этому часу {num(yTotal)}</span>
        </span>
      </div>
      <div className="rhythm-bars" role="img" aria-label={`Сегодня ${total} ответов модели`}>
        {rhythm.today.map((v, h) => {
          const y = rhythm.yesterday[h] ?? 0;
          return (
            <div key={h} className={`rhythm-col ${h === hour ? "is-now" : ""} ${h > hour ? "is-future" : ""}`} data-tip={`${String(h).padStart(2, "0")}:00 — сегодня ${v}, вчера ${y}`}>
              <span className="rhythm-ghost" style={{ height: `${(y / max) * 100}%` }} />
              {h <= hour && <span className="rhythm-bar" style={{ height: `${v ? Math.max(4, (v / max) * 100) : 0}%`, transitionDelay: `${h * 15}ms` }} />}
            </div>
          );
        })}
      </div>
      <div className="rhythm-axis faint num">
        {["00", "06", "12", "18", "23"].map((t) => <span key={t}>{t}</span>)}
      </div>
    </div>
  );
}

// ---------- Твой ход ----------

function TurnCard({ waiting, decisions, resting, snap, now }: { waiting: Live[]; decisions: RunView[]; resting: number; snap: Snapshot; now: number }) {
  const pname = (id: string | null) => (id ? snap.projects.find((p) => p.id === id)?.name : null) ?? "—";
  const total = waiting.length + decisions.length;
  // Карточка в разговоре ведущего подписана его именем и открывает его разговор
  const lname = (r: RunView) => leadName(leadOf(r), snap.leads ?? []);
  // Решения видны все, ждущие сессии — пока в карточке есть место; остаток раскрывается по нажатию
  const [all, setAll] = useState(false);
  const room = Math.max(0, 6 - decisions.length);
  const hidden = Math.max(0, waiting.length - room);
  return (
    <section className="card turn-card">
      <div className="card-head">
        <div className="card-title">
          <span className="dot dot-amber" />
          Твой ход
        </div>
        <span className="card-meta">{total ? `${total} ждут тебя` : ""}</span>
      </div>
      {total === 0 ? (
        <div className="empty">
          <b>Никто не ждёт</b>
          Все свежие сессии в работе или закрыты.
        </div>
      ) : (
        <ul className="turn-list">
          {decisions.map((r) => (
            <li key={r.id} className="menu-host" {...menuProps("run", r)}>
              <a href={r.kind === "jarvis" ? undefined : href.run(r.id)} onClick={r.kind === "jarvis" ? () => showLead(leadOf(r), false) : undefined} className="turn-row is-decision">
                <span className="turn-main">
                  <span className="clip">{r.kind === "jarvis" ? `${lname(r)} спрашивает` : r.title}</span>
                  <span className="amber clip">
                    {r.pending > 0 ? `нужно решение${r.pending > 1 ? ` · ${r.pending}` : ""}` : `ждёт ответов на опрос «${r.survey?.title ?? ""}»`} · {r.kind === "jarvis" ? (leadOf(r) === SENIOR ? "разговор" : "помощник") : pname(r.projectId)}
                    {r.kind === "worker" && leadOf(r) !== SENIOR ? ` · ${lname(r)}` : ""}
                  </span>
                </span>
                <ArrowUpRight size={15} className="faint" />
              </a>
              <MenuButton kind="run" subject={r} label={r.kind === "jarvis" ? lname(r) : r.title} />
            </li>
          ))}
          {(all ? waiting : waiting.slice(0, room)).map((l) => (
            <li key={l.sessionId} className="turn-item">
              <a href={l.runId ? href.run(l.runId) : href.session(l.sessionId)} className="turn-row">
                <span className="turn-main">
                  <span className="clip">{l.name ?? l.title ?? "Сессия"}</span>
                  <span className="faint clip">
                    {pname(l.project)} · {ago(l.lastAt ?? l.since, now)}
                  </span>
                </span>
                <ContextBar tokens={l.context} window={sessionWindow(l.sessionId, snap)} />
              </a>
              {l.hostSessionId && (
                <a className="turn-open" href={desktopLink(l.hostSessionId)} data-tip="Открыть эту сессию в десктопе Claude и ответить">
                  Ответить <ArrowUpRight size={12} />
                </a>
              )}
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 && (
        <button type="button" className="turn-more faint" onClick={() => setAll(!all)} aria-expanded={all}>
          {all ? "Свернуть" : `Ещё ${hidden} ${plural(hidden, ["ждёт", "ждут", "ждут"])} тебя`}
          <ChevronDown size={13} style={all ? { transform: "rotate(180deg)" } : undefined} />
        </button>
      )}
      {resting > 0 && (
        <a className="turn-more faint" href={href.sessions()}>
          Ещё {resting} {plural(resting, ["открытая сессия", "открытые сессии", "открытых сессий"])} без движения дольше 12 часов
          <ArrowUpRight size={13} />
        </a>
      )}
    </section>
  );
}

// ---------- Задачи ----------

function TasksCard({ tasks, projects }: { tasks: TaskLine[]; projects: ProjectSummary[] }) {
  const [text, setText] = useState("");
  const [section, setSection] = useState<"В работе" | "Жду">("В работе");
  const [closing, setClosing] = useState<Set<string>>(new Set());
  const open = tasks.filter((t) => !t.done && (t.section === "Жду" || t.section === "В работе"));
  const order = (t: TaskLine) => (t.section === "Жду" ? 0 : 1);
  const list = [...open].sort((a, b) => order(a) - order(b));
  const pid = (slug: string | null) => (slug ? (projects.find((p) => p.slug === slug) ?? projects.find((p) => p.name.toLowerCase() === slug.toLowerCase() || p.id === `doc:${slug.toLowerCase()}`))?.id : undefined);

  const done = async (t: TaskLine) => {
    setClosing((s) => new Set(s).add(t.text));
    if (await completeTask(t.ref ?? t.text) === null) setClosing((s) => {
      const next = new Set(s);
      next.delete(t.text);
      return next;
    });
  };
  const add = async () => {
    const v = text.trim();
    if (v) await sendFromField(v, setText, () => addTask(v, section));
  };

  return (
    <section className="card tasks-card">
      <div className="card-head">
        <div className="card-title">Задачи</div>
        <span className="card-meta">{open.length ? `${open.length} открыто` : ""}</span>
      </div>
      {list.length === 0 ? (
        <div className="empty">
          <b>Открытых задач нет</b>
          Добавь ниже или попроси Джарвиса.
        </div>
      ) : (
        <ul className="task-list">
          <AnimatePresence initial={false}>
            {list.slice(0, 7).map((t) => (
              <motion.li key={t.text} layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, x: 12, filter: "blur(4px)" }} transition={{ duration: 0.26, ease }} className={`task ${closing.has(t.text) ? "is-closing" : ""}`}>
                <button className="task-check" onClick={() => void done(t)} aria-label={`Закрыть: ${t.title}`}>
                  <Check size={12} strokeWidth={3} />
                </button>
                <span className="task-main">
                  <span className="task-title">{t.title.replace(/^Владелец:\s*/i, "").replace(/`/g, "")}</span>
                  <span className="task-meta">
                    {t.section === "Жду" && <span className="amber">жду</span>}
                    {t.project && (pid(t.project) ? <a href={href.project(pid(t.project)!)}>{t.project}</a> : <span>{t.project}</span>)}
                    {t.due && <span>срок {t.due}</span>}
                  </span>
                </span>
              </motion.li>
            ))}
          </AnimatePresence>
        </ul>
      )}
      <div className="task-add">
        <button className={`task-sec ${section === "Жду" ? "is-wait" : ""}`} onClick={() => setSection(section === "Жду" ? "В работе" : "Жду")} data-tip="Раздел: в работе или жду">
          {section === "Жду" ? "жду" : "в работе"}
        </button>
        <input value={text} onChange={(e) => setText(e.target.value)} onKeyDown={(e) => e.key === "Enter" && void add()} placeholder="Новая задача — Enter" />
        <button className="btn btn-ghost btn-icon btn-sm" onClick={() => void add()} disabled={!text.trim()} aria-label="Добавить задачу">
          <Plus />
        </button>
      </div>
    </section>
  );
}

// ---------- Недавние проекты ----------

function RecentCard({ projects, now }: { projects: ProjectSummary[]; now: number }) {
  const list = projects.filter((p) => p.kind !== "group" && p.lastAt).slice(0, 5);
  return (
    <section className="card recent-card">
      <div className="card-head">
        <div className="card-title">Где ты был</div>
        <a className="card-meta link" href={href.projects()}>
          все проекты
        </a>
      </div>
      <ul className="recent-list">
        {list.map((p) => (
          <li key={p.id} className="menu-host" {...menuProps("project", p)}>
            <a className="recent-row" href={href.project(p.id)}>
              <span className="recent-main">
                <span className="recent-name">
                  <span className="clip">{p.name}</span>
                  {p.stage && <span className="chip chip-ghost">этап {p.stage[0]}/{p.stage[1]}</span>}
                </span>
                <span className="faint clip">{p.where ?? p.about ?? `${p.sessions} ${plural(p.sessions, ["сессия", "сессии", "сессий"])}`}</span>
              </span>
              <span className="recent-side">
                <Weeks weeks={p.weeks} />
                <span className="faint">{ago(p.lastAt, now)}</span>
              </span>
            </a>
            <MenuButton kind="project" subject={p} label={p.name} />
          </li>
        ))}
      </ul>
    </section>
  );
}

// ---------- Машина ----------

/**
 * Машина владельца: свободная память, процессор, бронь под недавно стартовавших и деревья процессов запусков — кто
 * держит память (core/resources.ts). При тревоге — коралловая строка и кнопка «Приостановить самых тяжёлых».
 */
function MachineCard({ m }: { m: MachineView }) {
  const fmt = (n: number) => n.toLocaleString("ru-RU");
  const list = m.runs.filter((r) => r.procs > 0).slice(0, 6);
  return (
    <section className="card recent-card">
      <div className="card-head">
        <div className="card-title">
          Машина
          {m.alarm && <span className="dot dot-coral" />}
        </div>
        <span className="card-meta num">
          {m.freeGb !== null && m.totalGb !== null ? `свободно ${fmt(m.freeGb)} из ${fmt(m.totalGb)} ГБ` : "память: замер не удался"}{m.cpuPct !== null ? ` · процессор ${m.cpuPct} %` : ""}
          {m.reservedGb > 0 ? ` · бронь ${fmt(m.reservedGb)} ГБ` : ""}
        </span>
      </div>
      {m.alarm && (
        <div className="recent-row">
          <span className="recent-main">
            <span className="recent-name" style={{ color: "var(--coral)" }}>
              Мало памяти: команды самых тяжёлых ждут, новые запуски не стартуют
            </span>
          </span>
          <PauseHeavyButton className="btn btn-sm" />
        </div>
      )}
      {list.length ? (
        <ul className="recent-list">
          {list.map((r) => (
            <li key={r.runId}>
              <a className="recent-row" href={href.run(r.runId)}>
                <span className="recent-main">
                  <span className="recent-name">
                    <span className="clip">
                      {r.lead} · {r.title}
                    </span>
                    {r.braked && <span className="chip chip-ghost">ждёт памяти</span>}
                  </span>
                  {r.top && <span className="faint clip">больше всех: {r.top}</span>}
                </span>
                <span className="recent-side num">
                  <span>{fmt(r.gb)} ГБ</span>
                  <span className="faint">
                    процессов {r.procs}
                    {r.cpu !== null ? ` · ${r.cpu} %` : ""}
                  </span>
                </span>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="faint">Исполнители сейчас ничего на машине не держат.</p>
      )}
    </section>
  );
}

// ---------- Активность ----------

function ActivityCard({ snap, now }: { snap: Snapshot; now: number }) {
  const today = Math.floor(now / 86400e3);
  const g = useMemo(() => activityGrid(snap.activity, 52, now), [snap.activity, today]); // eslint-disable-line react-hooks/exhaustive-deps
  const todayKey = g.cols.at(-1)?.find((c) => !c.future && c.t + 86400e3 > now)?.key;
  return (
    <section className="card activity-card">
      <div className="card-head">
        <div className="card-title">Активность</div>
        <span className="card-meta">год · одна клетка — день, яркость — ответы модели</span>
      </div>
      <div className="act-grid" role="img" aria-label={`Ответов модели за год: ${num(g.total)}`}>
        {g.cols.map((col, i) => (
          <div key={i} className="act-col">
            {col.map((c) => (
              <span
                key={c.key}
                className={`act-cell l${c.level} ${c.future ? "future" : ""} ${c.key === todayKey ? "today" : ""}`}
                data-tip={c.future ? undefined : `${dayMonth(c.t)}: ${num(c.replies)} ${plural(c.replies, ["ответ", "ответа", "ответов"])}, ${c.sessions} ${plural(c.sessions, ["сессия", "сессии", "сессий"])}`}
              />
            ))}
          </div>
        ))}
      </div>
      <dl className="act-stats">
        <div>
          <dt>ответов</dt>
          <dd className="num">{num(g.total)}</dd>
        </div>
        <div>
          <dt>серия</dt>
          <dd className="num">
            {g.streak} <span className="faint">/ {g.longest}</span>
          </dd>
        </div>
        <div>
          <dt>пик</dt>
          <dd className="num" data-tip={g.best ? dayMonth(g.best.t) : undefined}>
            {g.best ? num(g.best.replies) : "—"}
          </dd>
        </div>
      </dl>
    </section>
  );
}

function BridgeSkeleton() {
  return (
    <div className="page bridge">
      <SnapshotWait className="card" title="Монитор не загрузился">
        <div className="skel" style={{ height: 34, width: "60%", marginBottom: 28 }} />
        <div className="grid">
          <div className="span-8 card" style={{ height: 320 }}>
            <div className="skel" style={{ height: "100%" }} />
          </div>
          <div className="span-4 card" style={{ height: 320 }}>
            <div className="skel" style={{ height: "100%" }} />
          </div>
        </div>
      </SnapshotWait>
    </div>
  );
}
