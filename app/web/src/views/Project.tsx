// Страница проекта для человека: паспорт (сейчас, этапы, дальше, от тебя, лента событий),
// а карта проекта целиком — под раскрывашкой. Детали для агента живут в agent/projects/.
import { AnimatePresence, motion } from "motion/react";
import { Archive, ArrowRight, Brain, ChevronDown, ChevronRight, CircleDot, FileText, GitBranch, GitCommitHorizontal, Hand, MessagesSquare, Pause, Play, RefreshCw, ScrollText, Sparkles, Star } from "lucide-react";
import { useEffect, useState } from "react";
import type { ProjectStatus, ProjectSummary, SessionSummary, TaskLine, TimelineEvent } from "../lib/types.ts";
import { ago, compact, num, plural } from "../lib/format.ts";
import { sessionWindow } from "../lib/derive.ts";
import { href, type ProjectSection } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { completeTask, openNewSession, post, setProjectStatus } from "../lib/control.ts";
import { SENIOR, askShown, useActiveLead, useLeadName } from "../lib/leads.ts";
import { announce } from "../lib/store.ts";
import { Markdown } from "../ui/Markdown.tsx";
import { Weeks } from "../ui/meters.tsx";
import { LoadError, Reveal, SelectMenu, ease, useJson, useNow } from "../ui/primitives.tsx";
import { pinnedFirst } from "../lib/derive.ts";
import { usePins } from "../lib/session-list.ts";
import { ContextFiles } from "../ui/ContextFiles.tsx";
import { ProjectCommands } from "../ui/ProjectCommands.tsx";
import { SessionRow } from "./Sessions.tsx";

interface ProjectResponse {
  project: ProjectSummary;
  markdown: string | null;
  sessions: SessionSummary[];
  timeline: TimelineEvent[];
  tasks: TaskLine[];
}

/** Здоровье проекта простыми словами: по давности последней активности. */
export function health(p: ProjectSummary, now: number): { tone: "lime" | "plain" | "faint"; text: string } {
  if (!p.lastAt) return { tone: "faint", text: "не трогали" };
  const d = (now - p.lastAt) / 86400e3;
  if (d < 1) return { tone: "lime", text: "активен сегодня" };
  if (d < 7) return { tone: "lime", text: `активен · ${ago(p.lastAt, now)}` };
  if (d < 30) return { tone: "plain", text: `тихо · ${ago(p.lastAt, now)}` };
  return { tone: "faint", text: `давно · ${ago(p.lastAt, now)}` };
}

const isNothing = (s: string | null | undefined) => !s || /^ничего/i.test(s.trim());

/** to — раздел из меню карточки проекта (#/p/<id>?to=map|sessions|tasks): страница прокручивает к нему, карту раскрывает. */
export function ProjectPage({ id, to }: { id: string; to?: ProjectSection }) {
  const [v, setV] = useState(0);
  const projectLive = useStore((s) => s.snap?.projects.find((x) => x.id === id));
  const { data, error, loading, reload } = useJson<ProjectResponse>(`/api/projects/${encodeURIComponent(id)}?v=${v}-${projectLive?.lastAt ?? 0}-${projectLive?.brief?.at ?? 0}`);
  const pins = usePins();
  const live = useStore((s) => s.snap?.live);
  // «Коротко» пишет программа, которой может не быть: чего оно ждёт — словами ядра
  const briefWait = useStore((s) => s.snap?.settings?.briefs?.waiting ?? null);
  const snap = useStore((s) => s.snap);
  const now = useNow(60e3);
  // «Спросить…» уходит ведущему последней открытой вкладки — как строка внизу
  const lead = useActiveLead();
  const leadLabel = useLeadName(lead);
  const [mapOpen, setMapOpen] = useState(to === "map");
  const [refreshing, setRefreshing] = useState(false);
  // Переход к разделу — когда страница собрана. Раздела нет на странице (карты без PROJECT.md) — остаёмся наверху.
  const loaded = !!data;
  useEffect(() => {
    if (!to || !loaded) return;
    if (to === "map") setMapOpen(true);
    const el = document.getElementById(`pp-${to}`);
    if (!el) return;
    requestAnimationFrame(() => {
      el.scrollIntoView({ block: "start", behavior: "smooth" });
      el.classList.remove("is-target");
      void el.offsetWidth; // перезапуск подсветки при переходе между разделами
      el.classList.add("is-target");
    });
  }, [to, loaded]);

  if (error && !data)
    return (
      <div className="page">
        <LoadError className="card" title="Проект не открылся" error={error} onRetry={reload} />
      </div>
    );
  if (!data)
    return (
      <div className="page">
        <div className="skel" style={{ height: 34, width: 280, marginBottom: 20 }} />
        <div className="card skel" style={{ height: 360 }} />
      </div>
    );

  const p = projectLive ?? data.project;
  const liveIds = new Map((live ?? []).map((l) => [l.sessionId, l]));
  const h = health(p, now);
  const b = p.brief;
  const stageTotal = p.stage?.[1] ?? p.stages.length;
  const stageNow = p.stage?.[0] ?? 0;
  const stages = Array.from({ length: stageTotal }, (_, i) => p.stages[i] ?? `Этап ${i + 1}`);
  const nowText =
    b?.now ?? p.where ?? p.about ?? (!p.sessions ? "В истории сессий этой папки пока пусто." : briefWait ? `Карты проекта нет, «коротко» ${briefWait.split(":")[0]}.` : "Карты проекта нет. Джарвис соберёт короткое описание по истории сессий.");

  const refreshBrief = async () => {
    setRefreshing(true);
    try {
      await post(`/api/projects/${encodeURIComponent(p.id)}/brief`, {});
      announce({ tone: "plain", title: "Джарвис обновляет «коротко»", detail: p.name });
    } catch (e) {
      announce({ tone: "coral", title: "Не удалось поставить в очередь", detail: (e as Error).message });
    }
    setTimeout(() => {
      setRefreshing(false);
      setV((x) => x + 1);
    }, 4000);
  };

  return (
    <div className="page">
      {error && <LoadError title="Проект не обновился" error={error} onRetry={reload} stale />}
      <Reveal>
        <div className="crumbs">
          <a href={href.projects()}>Проекты</a>
          <ChevronRight size={13} />
          <span>{p.kind === "documents" ? "в папке проектов" : p.group ?? "вне папки проектов"}</span>
        </div>
      </Reveal>

      <Reveal i={1}>
        <section className="card passport">
          <div className="pp-head">
            <h1 className="pp-name">{p.name}</h1>
            <span className={`chip pp-health tone-${h.tone}`}>
              <span className={`dot ${h.tone === "lime" ? "dot-lime" : ""}`} style={{ width: 6, height: 6 }} />
              {h.text}
            </span>
            {p.stale ? (
              <span className="chip chip-amber" data-tip="После последней правки PROJECT.md было много работы — карта могла отстать">
                карта отстала · {p.stale.sessions + p.stale.commits} {plural(p.stale.sessions + p.stale.commits, ["событие", "события", "событий"])}
              </span>
            ) : p.hasProjectMd ? (
              <span className="chip">карта свежая</span>
            ) : null}
            <span className="pp-source faint">
              {b?.source === "project" ? "«коротко» пишет агент проекта" : b?.source === "jarvis" ? `«коротко» написал Джарвис · ${ago(b.at, now)}` : ""}
            </span>
          </div>

          <p className="pp-now">{nowText}</p>

          {stageTotal > 0 && (
            <div className="pp-stages" style={{ gridTemplateColumns: `repeat(${stageTotal}, minmax(0, 1fr))` }}>
              {stages.map((name, i) => {
                const state = i + 1 < stageNow ? "done" : i + 1 === stageNow ? "now" : "next";
                return (
                  <div key={i} className={`pp-stage is-${state}`}>
                    <motion.span className="pp-bar" initial={{ scaleX: 0 }} animate={{ scaleX: 1 }} transition={{ duration: 0.5, ease, delay: 0.15 + i * 0.06 }} />
                    <span className="pp-stage-name clip" data-tip={name}>
                      {name}
                      {state === "now" && <b> · сейчас</b>}
                    </span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="pp-tiles">
            <div className="pp-tile">
              <span className="pp-label"><ArrowRight size={13} /> дальше</span>
              <p>{b?.next ?? "Не записано"}</p>
            </div>
            <div id="pp-tasks" className={`pp-tile ${!isNothing(b?.you) || data.tasks.length ? "is-you" : ""}`}>
              <span className="pp-label"><Hand size={13} /> от тебя</span>
              <p>{b?.you && !isNothing(b.you) ? b.you : data.tasks.length ? `${data.tasks.length} ${plural(data.tasks.length, ["задача", "задачи", "задач"])} ниже` : "Ничего — можно не заходить"}</p>
              {data.tasks.length > 0 && (
                <ul className="pp-tasks">
                  {data.tasks.slice(0, 4).map((t) => (
                    <li key={t.text}>
                      <button className="task-check" onClick={async () => (await completeTask(t.ref ?? t.text), setV((x) => x + 1))} aria-label={`Закрыть: ${t.title}`} />
                      <span>{t.title.replace(/^Владелец:\s*/i, "").replace(/`/g, "")}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
            <div className="pp-tile">
              <span className="pp-label">12 недель</span>
              <Weeks weeks={p.weeks} />
              <span className="faint pp-mini">
                {p.sessions} {plural(p.sessions, ["сессия", "сессии", "сессий"])} · {compact(p.replies)} ответов
              </span>
            </div>
          </div>

          {data.timeline.length > 0 && (
            <div className="pp-timeline">
              <span className="pp-label">что происходило</span>
              <ul>
                {data.timeline.map((e, i) => (
                  <motion.li key={`${e.t}-${i}`} initial={{ opacity: 0, x: -6 }} animate={{ opacity: 1, x: 0 }} transition={{ duration: 0.3, ease, delay: 0.2 + i * 0.04 }}>
                    <span className="pp-tl-icon">{e.kind === "commit" ? <GitCommitHorizontal size={13} /> : <MessagesSquare size={13} />}</span>
                    <span className="pp-tl-when faint">{ago(e.t, now)}</span>
                    <span className="pp-tl-main">
                      {e.href ? <a href={e.href} className="clip">{e.title}</a> : <span className="clip">{e.title}</span>}
                      {e.detail && <span className="faint pp-tl-detail">{e.detail}</span>}
                    </span>
                  </motion.li>
                ))}
              </ul>
            </div>
          )}

          <div className="project-actions">
            {p.path && (
              <button className="btn btn-primary" onClick={() => openNewSession(p.id)}>
                <Play /> Новая сессия
              </button>
            )}
            <button className="btn" onClick={() => void askShown(lead, `[Я смотрю проект ${p.name}, страница #/p/${p.id}]\nЧто с этим проектом сейчас и какой следующий шаг? Если нужно решение — спроси вариантами.`, false)}>
              <Sparkles /> {lead === SENIOR ? "Спросить Джарвиса" : `Спросить: ${leadLabel}`}
            </button>
            {p.kind === "documents" && b?.source !== "project" && (
              <button
                className="btn btn-ghost"
                onClick={() => void refreshBrief()}
                disabled={refreshing || !!briefWait}
                data-tip={briefWait ? `«Коротко» ${briefWait}. Включить его — в настройках, раздел программ.` : "Джарвис перечитает карту, последние сессии и коммиты и напишет «коротко» заново"}
              >
                <RefreshCw className={refreshing ? "spin" : ""} /> {briefWait ? `«Коротко» ${briefWait.split(":")[0]}` : "Обновить «коротко»"}
              </button>
            )}
            <SelectMenu<ProjectStatus>
              value={p.status}
              onChange={(v) => void setProjectStatus(p.id, v)}
              ariaLabel="Статус проекта для Джарвиса"
              align="right"
              size="md"
              width={256}
              className="pp-status-menu"
              options={[
                { value: "pinned", label: "Ключевой", hint: "всегда в фокусе на главной и в памяти Джарвиса", icon: <Star size={13} />, tone: "lime" },
                { value: "active", label: "В работе", hint: "обычный живой проект", icon: <CircleDot size={13} /> },
                { value: "paused", label: "На паузе", hint: "не тревожит в «Зависло»", icon: <Pause size={13} />, tone: "amber" },
                { value: "archived", label: "В архиве", hint: "скрыт из списка и не тратит токены", icon: <Archive size={13} /> },
              ]}
            />
          </div>
        </section>
      </Reveal>

      {p.path && (
        <div className="grid" style={{ marginTop: 16 }}>
          {p.kind === "documents" && (
            <Reveal i={2} className="span-7">
              <ProjectCommands id={p.id} />
            </Reveal>
          )}
          <Reveal i={2} className={p.kind === "documents" ? "span-5" : "span-12"}>
            <ContextFiles id={p.id} />
          </Reveal>
        </div>
      )}

      <div className="grid" style={{ marginTop: 16 }}>
        <Reveal i={2} className="span-7">
          <section className="card" id="pp-map">
            <button className="map-toggle" onClick={() => setMapOpen(!mapOpen)} aria-expanded={mapOpen}>
              <span className="card-title">Карта проекта целиком</span>
              <span className="chips-row" style={{ margin: 0 }}>
                {p.hasProjectMd && <span className="chip"><FileText />PROJECT.md</span>}
                {p.hasClaudeMd && <span className="chip"><ScrollText />CLAUDE.md</span>}
                {p.hasMemory && <span className="chip"><Brain />память</span>}
                {p.git?.branch && <span className="chip"><GitBranch />{p.git.branch}</span>}
              </span>
              <ChevronDown size={16} className={`map-chev ${mapOpen ? "is-open" : ""}`} />
            </button>
            <AnimatePresence initial={false}>
              {mapOpen && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.32, ease }} style={{ overflow: "hidden" }}>
                  <div style={{ paddingTop: 16 }}>
                    {data.markdown ? (
                      <Markdown source={data.markdown} />
                    ) : (
                      <div className="empty">
                        <b>PROJECT.md нет</b>
                        Карта появится, когда её заведёт агент в этом проекте.
                      </div>
                    )}
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
            {p.path && <p className="mono faint pp-path clip">{p.path}</p>}
          </section>
        </Reveal>
        <Reveal i={3} className="span-5">
          <section className="card" id="pp-sessions">
            <div className="card-head">
              <div className="card-title">Сессии</div>
              <span className="card-meta">
                {num(data.sessions.length)} · {compact(p.outputTokens)} токенов вывода
              </span>
            </div>
            {data.sessions.length === 0 ? (
              <div className="empty">
                <b>Истории пока нет</b>
                Сессия появится здесь после первого разговора с агентом в этой папке.
              </div>
            ) : (
              <ul className="srows compact">
                {pinnedFirst(data.sessions, pins).slice(0, 30).map((s) => (
                  <SessionRow key={s.id} s={s} live={liveIds.get(s.id)} window={snap && sessionWindow(s.id, snap)} now={now} hideProject />
                ))}
              </ul>
            )}
          </section>
        </Reveal>
      </div>
      {loading && <span className="sr-only">Обновляю</span>}
    </div>
  );
}
