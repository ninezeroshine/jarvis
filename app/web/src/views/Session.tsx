// Страница сессии: кривая контекста, приборы и лента. Клик по кривой переносит ленту к этому моменту.
import { motion } from "motion/react";
import { Bot, ChevronDown, ChevronRight, FilePen, FileText, FolderSearch, Globe, ListTodo, Minimize2, Search, Sparkles, Terminal, Wrench } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Item, Page, SessionDetail } from "../lib/types.ts";
import { ago, compact, dayMonth, duration, hhmm, modelName, num, plural, tok } from "../lib/format.ts";
import { post, setUi } from "../lib/control.ts";
import { questionText, sessionWindow } from "../lib/derive.ts";
import { onOldPlace } from "../lib/place.ts";
import { href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { hiddenThoughts, useFeedLevel, useOpenSet } from "../lib/feed.ts";
import { StepDiffView } from "../ui/Diff.tsx";
import { StepRow } from "../ui/StepRow.tsx";
import { FeedLevelButton } from "../ui/PlanPin.tsx";
import { ThoughtRow } from "../ui/Thought.tsx";
import { Markdown } from "../ui/Markdown.tsx";
import { MenuButton, menuProps } from "../ui/ContextMenu.tsx";
import { ContextField } from "../ui/meters.tsx";
import { SessionPin } from "./Sessions.tsx";
import { ResumeButton } from "./ResumeSession.tsx";
import { LoadError, Reveal, SwapText, ease, useJson, useNow } from "../ui/primitives.tsx";

function ContinueCodex({ id, projectId }: { id: string; projectId: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const open = async () => {
    setBusy(true);
    setError("");
    try {
      const { task } = await post<{ task: string }>(`/api/sessions/${id}/brief`, {});
      setUi({ newSession: { open: true, projectId, task, codex: true } });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  return <div>
    <button className="btn btn-primary" disabled={busy} onClick={open}>{busy ? "Собираю выжимку…" : "Продолжить"}</button>
    <p className="field-hint faint">Откроется черновик новой сессии</p>
    {error && <p role="alert" className="coral">{error}</p>}
  </div>;
}

export function SessionPage({ id, at }: { id: string; at?: number }) {
  const version = useStore((s) => s.snap?.sessions.find((x) => x.id === id)?.lastAt ?? 0);
  const { data: s, error, reload } = useJson<SessionDetail & { copied?: number }>(`/api/sessions/${id}?v=${version}`);
  const live = useStore((s) => s.snap?.live.find((l) => l.sessionId === id));
  const projectName = useStore((st) => (s ? st.snap?.projects.find((p) => p.id === s.project)?.name : undefined));
  const fallback = useStore((s) => s.snap && sessionWindow(id, s.snap));
  const window = s?.program ? s.window ?? null : fallback;
  const now = useNow(1000);
  const [focus, setFocus] = useState<number | undefined>(at);

  if (error && !s)
    return (
      <div className="page">
        <LoadError className="card" title="Сессия не открылась" error={error} onRetry={reload} />
      </div>
    );
  if (!s)
    return (
      <div className="page">
        <div className="skel" style={{ height: 34, width: "50%", marginBottom: 20 }} />
        <div className="card skel" style={{ height: 220 }} />
      </div>
    );

  const working = live?.state === "working";
  const finished = live?.state === "turn" && !!live.program;
  const liveText = !live ? "" : working ? live.doing ?? "работает" : live.state === "waiting" ? questionText(live) :
    `${finished ? "Ход завершён" : "твой ход"} · ${ago(live.lastAt ?? live.since, now)}`;
  const topTools = Object.entries(s.tools).sort((a, b) => b[1] - a[1]).slice(0, 8);
  const maxTool = topTools[0]?.[1] ?? 1;
  return (
    <div className="page">
      {error && <LoadError title="Сессия не обновилась" error={error} onRetry={reload} stale />}
      <Reveal className="page-head">
        <div style={{ minWidth: 0, flex: 1 }}>
          <div className="crumbs">
            <a href={href.sessions()}>Сессии</a>
            <ChevronRight size={13} />
            <a href={href.project(s.project)}>{projectName ?? "проект"}</a>
          </div>
          <h1 className="page-title session-title">{s.title}</h1>
          <div className="chips-row">
            <SessionPin s={s} />
            {live && (
              <span className={`chip ${working ? "chip-lime" : finished ? "" : "chip-amber"}`}>
                <span className={`dot ${working ? "dot-lime is-live" : finished ? "" : "dot-amber"}`} style={{ width: 6, height: 6 }} />
                <SwapText text={liveText} />
              </span>
            )}
            {s.model && <span className="chip">{modelName(s.model)}</span>}
            {s.startedAt && <span className="chip">начата {dayMonth(s.startedAt)}, {hhmm(s.startedAt)}</span>}
            {!s.messagesOnly && s.startedAt && s.lastAt && <span className="chip">{s.program ? "длительность" : "идёт"} {duration(s.lastAt - s.startedAt)}</span>}
            {s.gitBranch && s.gitBranch !== "HEAD" && <span className="chip">{s.gitBranch}</span>}
            {!!s.copied && (
              <span className="chip" data-tip="Разговор начат копией другой сессии. Её ответы, токены и дни здесь не посчитаны">
                копия: {num(s.copied)} {plural(s.copied, ["ответ", "ответа", "ответов"])} из прошлой сессии
              </span>
            )}
            {s.program && !s.messagesOnly && !live && <span className="chip">{s.turn === "done" ? "Ход завершён" : s.turn === "aborted" ? "Ход прерван" : "Состояние неизвестно"}</span>}
            {s.version && <span className="chip chip-ghost">{s.program ?? "Claude Code"} {s.version}</span>}
          </div>
        </div>
        {s.program === "Codex" ? <ContinueCodex key={id} id={id} projectId={s.project} /> :
          s.program ? <span className="faint">Только чтение</span> : <ResumeButton id={id} version={version} />}
      </Reveal>

      {s.lastReply && (
        <Reveal i={1}>
          <section className="card outcome">
            <span className="pp-label">{s.program ? "последний ответ" : "чем закончилось"}</span>
            <Markdown source={s.lastReply.length > 700 ? s.lastReply.slice(0, 700).replace(/\s+\S*$/, "") + " …" : s.lastReply} />
          </section>
        </Reveal>
      )}
      <div className="grid" style={{ marginTop: s.lastReply ? 16 : 0 }}>
        {!s.messagesOnly && <Reveal i={1} className="span-8">
          <section className="card">
            <div className="card-head">
              <div className="card-title">
                Кривая контекста
                <span className="card-meta">
                  пик {tok(s.contextPeak)} · {s.compactions} {plural(s.compactions, ["сжатие", "сжатия", "сжатий"])}
                </span>
              </div>
              <span className="card-meta">клик — перейти к моменту</span>
            </div>
            <ContextCurve curve={s.curve} window={window ?? (s.contextPeak || 1)} onPick={setFocus} />
          </section>
        </Reveal>}
        {!s.messagesOnly && <Reveal i={2} className="span-4">
          <section className="card session-side">
            <div className="session-ctx">
              <ContextField tokens={s.context} window={window} />
              <dl className="mini-stats">
                <div><dt>ответов</dt><dd className="num">{num(s.replies)}</dd></div>
                <div><dt>промптов</dt><dd className="num">{num(s.prompts)}</dd></div>
                <div><dt>вывод</dt><dd className="num">{compact(s.tokens.output)}</dd></div>
                <div><dt>субагентов</dt><dd className="num">{s.subagents}</dd></div>
              </dl>
            </div>
            {topTools.length > 0 && (
              <div className="tools-bars">
                {topTools.map(([name, n]) => (
                  <div key={name} className="tools-bar">
                    <span className="clip" data-tip={name}>{name.replace(/^mcp__(.+?)__/, "")}</span>
                    <span className="tools-bar-track"><span style={{ width: `${(n / maxTool) * 100}%` }} /></span>
                    <span className="faint num">{num(n)}</span>
                  </div>
                ))}
              </div>
            )}
          </section>
        </Reveal>}
        <Reveal i={3} className="span-12">
          <Transcript id={id} focusAt={focus} version={version} messagesOnly={s.messagesOnly} />
        </Reveal>
      </div>
    </div>
  );
}

// ---------- Кривая контекста ----------

/** window — высота шкалы: окно модели, а пока оно неизвестно — пик самой сессии. */
function ContextCurve({ curve, window, onPick }: { curve: [number, number][]; window: number; onPick: (t: number) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [hover, setHover] = useState<{ x: number; y: number; t: number; v: number } | null>(null);
  // Ось X — порядок ходов, а не время: ночная пауза не должна рисоваться плавным спадом.
  // Паузы длиннее двух часов отмечены отдельно.
  const geo = useMemo(() => {
    if (curve.length < 2) return null;
    const n = curve.length - 1;
    const X = (i: number) => (i / n) * 1000;
    const Y = (v: number) => 150 - Math.min(1, v / window) * 140;
    let line = "";
    curve.forEach(([, v], i) => (line += `${i ? "L" : "M"} ${X(i).toFixed(1)} ${Y(v).toFixed(1)} `));
    const compactions = curve.flatMap(([, v], i) => (v === 0 ? [X(i) / 10] : []));
    const pauses = curve.flatMap(([t], i) => {
      const gap = i > 0 ? t - curve[i - 1]![0] : 0;
      return gap > 2 * 3600e3 ? [{ x: (X(i - 0.5) / 10), gap }] : [];
    });
    return { n, X, Y, line, area: `${line} L 1000 150 L 0 150 Z`, compactions, pauses };
  }, [curve, window]);

  if (!geo)
    return (
      <div className="empty" style={{ height: 170 }}>
        <b>Кривой пока нет</b>
        Модель ещё не отвечала в этой сессии.
      </div>
    );

  const pointAt = (e: React.MouseEvent) => {
    const r = box.current!.getBoundingClientRect();
    const rel = Math.min(1, Math.max(0, (e.clientX - r.left) / r.width));
    const i = Math.round(rel * geo.n);
    const p = curve[i]!;
    return { x: geo.X(i) / 10, y: (geo.Y(p[1]) / 150) * 100, t: p[0], v: p[1] };
  };

  return (
    <div className="curve" ref={box} onMouseMove={(e) => setHover(pointAt(e))} onMouseLeave={() => setHover(null)} onClick={(e) => onPick(pointAt(e).t)}>
      <svg viewBox="0 0 1000 150" preserveAspectRatio="none" aria-label="Рост контекста во времени">
        {[0.25, 0.5, 0.75, 1].map((f) => (
          <line key={f} x1={0} x2={1000} y1={150 - f * 140} y2={150 - f * 140} className="curve-grid" />
        ))}
        <motion.path d={geo.area} className="curve-area" initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: 0.6, delay: 0.3 }} />
        <motion.path d={geo.line} className="curve-line" vectorEffect="non-scaling-stroke" initial={{ pathLength: 0 }} animate={{ pathLength: 1 }} transition={{ duration: 0.9, ease }} />
      </svg>
      <div className="curve-y faint" aria-hidden>
        {[1, 0.75, 0.5, 0.25].map((f) => (
          <span key={f} style={{ top: `${((150 - f * 140) / 150) * 100}%` }}>{tok(window * f)}</span>
        ))}
      </div>
      {geo.compactions.map((x) => (
        <span key={`c${x}`} className="curve-compact" style={{ left: `${x}%` }} data-tip="Сжатие контекста" />
      ))}
      {geo.pauses.map((p) => (
        <span key={`p${p.x}`} className="curve-pause" style={{ left: `${p.x}%` }} data-tip={`Пауза ${duration(p.gap)}`} />
      ))}
      {hover && (
        <>
          <span className="curve-cursor" style={{ left: `${hover.x}%` }} />
          <span className="curve-dot" style={{ left: `${hover.x}%`, top: `${hover.y}%` }} />
          <span className="curve-tip" style={{ left: `${hover.x}%` }}>
            <b className="num">{tok(hover.v)}</b> · {dayMonth(hover.t)}, {hhmm(hover.t)}
          </span>
        </>
      )}
    </div>
  );
}

// ---------- Лента ----------

type Group = { kind: "prompt" | "text" | "compact"; item: Item } | { kind: "steps"; items: Item[] };

function groupItems(items: Item[]): Group[] {
  const out: Group[] = [];
  for (const it of items) {
    if (it.k === "tool" || it.k === "result" || it.k === "thinking") {
      const last = out.at(-1);
      if (last?.kind === "steps") last.items.push(it);
      else out.push({ kind: "steps", items: [it] });
    } else out.push({ kind: it.k, item: it });
  }
  return out;
}

function Transcript({ id, focusAt, version, messagesOnly }: { id: string; focusAt?: number; version: number; messagesOnly?: boolean }) {
  const [page, setPage] = useState<Page | null>(null);
  const [busy, setBusy] = useState(false);
  /** Сбой помнит свой запрос: «Повторить» делает то, что не вышло, а не первую загрузку поверх раскрытой истории. */
  const [failed, setFailed] = useState<{ error: string; again: () => void } | null>(null);
  const [flash, setFlash] = useState<number | null>(null);
  const [attempt, setAttempt] = useState(0);
  const atEnd = page ? page.to === page.total : false;
  const root = useRef<HTMLDivElement>(null);
  const pendingScroll = useRef<number | null>(null);
  /** Разговор открывается с конца: перехода к месту нет, и человек не вернулся туда, где уже читал. */
  const toEnd = useRef(!focusAt && !onOldPlace());

  const get = useCallback(async (q: string, again: () => void) => {
    setBusy(true);
    setFailed(null);
    try {
      const r = await fetch(`/api/sessions/${id}/items?${q}`);
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `ошибка ${r.status}`);
      return j as Page;
    } catch (e) {
      setFailed({ error: (e as Error).message, again });
      return null;
    } finally {
      setBusy(false);
    }
  }, [id]);

  // Первая загрузка и переход по кривой.
  useEffect(() => {
    let alive = true;
    get(focusAt ? `around=${focusAt}&limit=120` : "limit=120", () => setAttempt((n) => n + 1)).then((p) => {
      if (!alive || !p) return;
      setPage(p);
      if (focusAt) {
        const target = p.items.reduce<Item | null>((best, it) => ("t" in it && (!best || !("t" in best) || Math.abs(it.t - focusAt) < Math.abs(best.t - focusAt)) ? it : best), null);
        pendingScroll.current = target?.i ?? null;
      }
    });
    return () => {
      alive = false;
    };
  }, [get, focusAt, attempt]);

  // Живая сессия: если лента у конца — дочитываем новое.
  const refresh = async () => {
    const p = await get("limit=60", refresh);
    if (!p) return;
    setPage((cur) => {
      if (!cur) return p;
      // Пока связи не было, строк набралось больше, чем в хвосте: дыру не склеиваем, остаток откроет «Показать дальше»
      if (p.from > cur.to) return { ...cur, total: p.total };
      return { total: p.total, from: cur.from, to: p.to, items: [...cur.items.filter((x) => x.i < p.from), ...p.items] };
    });
  };
  useEffect(() => {
    if (page && atEnd && version) void refresh();
  }, [version]); // eslint-disable-line react-hooks/exhaustive-deps

  useLayoutEffect(() => {
    const i = pendingScroll.current;
    if (page && toEnd.current) {
      toEnd.current = false;
      // Пока лента грузилась, страницу уже прокрутили — человек выбрал место сам
      const last = i === null && window.scrollY < 8 ? [...(root.current?.querySelectorAll<HTMLElement>("[data-i]") ?? [])].at(-1) : undefined;
      // Длинный последний ответ читают с начала, короткий виден вместе с концом страницы
      if (last && last.offsetHeight > window.innerHeight * 0.6) last.scrollIntoView({ block: "start" });
      else if (last) window.scrollTo({ top: document.documentElement.scrollHeight });
    }
    if (i === null || !root.current) return;
    pendingScroll.current = null;
    // Блок помечен номером первой строки, искомая может лежать внутри: берём последний блок не дальше цели.
    const blocks = [...root.current.querySelectorAll<HTMLElement>("[data-i]")];
    const el = blocks.filter((b) => Number(b.dataset.i) <= i).at(-1) ?? blocks[0];
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
    setFlash(el ? Number(el.dataset.i) : null);
    const t = setTimeout(() => setFlash(null), 1600);
    return () => clearTimeout(t);
  }, [page]);

  const earlier = async () => {
    if (!page) return;
    const p = await get(`before=${page.from}&limit=120`, earlier);
    // Склейка — с текущей лентой: пока шёл запрос, в её конец могло дочитаться новое
    if (p) setPage((cur) => (cur?.from === page.from ? { total: p.total, from: p.from, to: cur.to, items: [...p.items, ...cur.items] } : cur));
  };
  const later = async () => {
    if (!page) return;
    const p = await get(`before=${Math.min(page.total, page.to + 120)}&limit=120`, later);
    if (p) setPage((cur) => (cur?.to === page.to ? { total: p.total, from: cur.from, to: p.to, items: [...cur.items, ...p.items.filter((x) => x.i >= cur.to)] } : cur));
  };

  const groups = useMemo(() => groupItems(page?.items ?? []), [page]);

  return (
    <section className="card transcript" ref={root}>
      <div className="card-head">
        <div className="card-title">
          Лента
          {page && <span className="card-meta num">строки {num(page.from + 1)}–{num(page.to)} из {num(page.total)}</span>}
        </div>
        {busy && <span className="card-meta">загружаю…</span>}
        {!messagesOnly && <FeedLevelButton />}
      </div>
      {failed && <LoadError title="Лента не загрузилась" error={failed.error} onRetry={failed.again} stale={!!page} />}
      {!page && !failed && <div className="skel" style={{ height: 300 }} />}
      {page && page.from > 0 && (
        <button className="btn btn-ghost tr-more" onClick={earlier} disabled={busy}>
          Показать раньше · ещё {num(page.from)}
        </button>
      )}
      {page && page.items.length === 0 && <div className="empty">В этой сессии пока нет сообщений.</div>}
      {/* Выделение в репликах даёт плашку только с «Копировать»: поля ответа у истории нет (ui/SelectionBar.tsx) */}
      <div className="tr-flow" data-sel-scope="">
        {groups.map((g, gi) => {
          const firstI = g.kind === "steps" ? g.items[0]!.i : g.item.i;
          const lit = flash !== null && firstI === flash;
          return (
            <div key={`${firstI}-${gi}`} data-i={firstI} className={`tr-block ${lit ? "is-flash" : ""}`}>
              {g.kind === "prompt" && g.item.k === "prompt" && <Prompt text={g.item.text} t={g.item.t} />}
              {g.kind === "text" && g.item.k === "text" && <Reply text={g.item.text} t={g.item.t} ctx={g.item.ctx} uuid={g.item.uuid} sessionId={id} />}
              {g.kind === "compact" && g.item.k === "compact" && (
                <div className="tr-compact">
                  <Minimize2 size={13} /> Сжатие контекста{g.item.pre ? ` · было ${tok(g.item.pre)}` : ""}
                </div>
              )}
              {g.kind === "steps" && <Steps items={g.items} />}
            </div>
          );
        })}
      </div>
      {page && !atEnd && (
        <button className="btn btn-ghost tr-more" onClick={later} disabled={busy}>
          Показать дальше · ещё {num(page.total - page.to)}
        </button>
      )}
    </section>
  );
}

function Prompt({ text, t }: { text: string; t: number }) {
  const [open, setOpen] = useState(false);
  const long = text.length > 900;
  return (
    <div className="tr-prompt" data-sel="msg">
      <div className="tr-who amber">Ты · {hhmm(t)}</div>
      <div className={`tr-prompt-text ${long && !open ? "is-cut" : ""}`}>{text}</div>
      {long && (
        <button className="tr-toggle faint" onClick={() => setOpen(!open)}>
          {open ? "Свернуть" : "Показать целиком"}
        </button>
      )}
    </div>
  );
}

function Reply({ text, t, ctx, uuid, sessionId }: { text: string; t: number; ctx?: number; uuid?: string; sessionId: string }) {
  const subject = { runId: "", k: "text" as const, id: uuid ?? String(t), text, ...(uuid ? { branch: () => setUi({ resume: { sessionId, at: uuid, t } }) } : {}) };
  return (
    <div className="tr-reply" data-sel="msg" {...menuProps("message", subject)}>
      <div className="tr-who tr-who-menu">
        <span className="lime">Агент</span> · {hhmm(t)}
        {ctx ? <span className="faint"> · контекст {tok(ctx)}</span> : null}
        <MenuButton kind="message" subject={subject} label="ответ агента" />
      </div>
      <Markdown source={text} />
    </div>
  );
}

const TOOL_ICON: Record<string, typeof Wrench> = {
  Bash: Terminal, PowerShell: Terminal, Edit: FilePen, Write: FilePen, MultiEdit: FilePen, NotebookEdit: FilePen,
  Read: FileText, Grep: Search, Glob: FolderSearch, Agent: Bot, Task: Bot, WebFetch: Globe, WebSearch: Globe,
  Skill: Sparkles, TodoWrite: ListTodo,
};

function Steps({ items }: { items: Item[] }) {
  const results = new Map(items.filter((x): x is Extract<Item, { k: "result" }> => x.k === "result").map((r) => [r.id, r]));
  const level = useFeedLevel();
  const full = level === "full";
  const tools = items.filter((x) => x.k === "tool" || (x.k === "thinking" && level !== "plain"));
  const [isShown, flip] = useOpenSet(full);
  const collapsed = tools.length > 8 && !full;
  const [all, setAll] = useState(false);
  const shown = collapsed && !all ? [...tools.slice(0, 3), null, ...tools.slice(-3)] : tools;
  if (!tools.length) return null;
  return (
    <div className="tr-steps">
      {shown.map((it, idx): ReactNode => {
        if (it === null)
          return (
            <button key="more" className="tr-step tr-step-more faint" onClick={() => setAll(true)}>
              <ChevronDown size={13} /> ещё {tools.length - 6} {plural(tools.length - 6, ["шаг", "шага", "шагов"])}
              {hiddenThoughts(tools.slice(3, -3).filter((x) => x.k === "thinking").length)}
            </button>
          );
        // Сколько думал, транскрипт не хранит: строка без времени
        if (it.k === "thinking") {
          const id = `th-${it.i}`;
          return <ThoughtRow key={`${id}-${idx}`} className="tr-step" text={it.text} open={isShown(id)} onToggle={() => flip(id)} />;
        }
        if (it.k !== "tool") return null;
        const Icon = TOOL_ICON[it.name] ?? (it.name.startsWith("mcp__") ? Globe : Wrench);
        const r = results.get(it.id);
        const isOpen = isShown(it.id);
        return (
          <div key={`${it.id}-${idx}`} className={`tr-step-wrap ${isOpen ? "is-open" : ""}`}>
            <StepRow
              className="tr-step"
              head={
                <>
                  <Icon size={13} />
                  <span className="tr-tool">{it.name.replace(/^mcp__(.+?)__/, "")}</span>
                </>
              }
              target={it.target}
              step={it}
              diff={r?.diff}
              open={isOpen}
              onToggle={r ? () => flip(it.id) : undefined}
            >
              {r?.err && <span className="dot dot-coral" style={{ width: 6, height: 6 }} />}
            </StepRow>
            {isOpen && r?.diff && <StepDiffView diff={r.diff} file={it.file} />}
            {isOpen && r && !r.diff && (
              <motion.pre className="tr-result mono" initial={{ opacity: 0, height: 0 }} animate={{ opacity: 1, height: "auto" }} transition={{ duration: 0.22, ease }}>
                {r.preview || "(пустой вывод)"}
              </motion.pre>
            )}
          </div>
        );
      })}
    </div>
  );
}
