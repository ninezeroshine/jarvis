// Все сессии: живые сверху, поиск по названию и первому промпту.
import { ChevronRight, Pin, Search } from "lucide-react";
import { useLayoutEffect, useMemo, useRef } from "react";
import type { Live, SessionSummary } from "../lib/types.ts";
import { marks, moreText, startText, useTextSearch, type TextSearch } from "../lib/find.ts";
import { ago, dayMonth, hhmm, modelName, num, plural } from "../lib/format.ts";
import { useKept } from "../lib/place.ts";
import { href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { useSessionSearch } from "../lib/session-search.ts";
import { ContextBar } from "../ui/meters.tsx";
import { setPin, usePins } from "../lib/session-list.ts";
import { FRESH_TURN, ctxWindowOf, sessionLabels as labels, programOf, sessionGroups, type SessionGroup as Group } from "../lib/derive.ts";
import { Reveal, Segmented, useNow } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";

type Filter = "all" | "live" | "today" | "week";

/** Строк за раз: тысячи строк с приборами заметно тормозят набор в поиске. */
const PAGE = 80;
const order = Object.keys(labels) as Group[];

export function Sessions() {
  const snap = useStore((s) => s.snap);
  const now = useNow(30e3);
  const [filter, setFilter] = useKept<Filter>("sessions:filter", "all");
  const [q, setQ] = useKept("sessions:q", "");
  const [program, setProgram] = useKept("sessions:program", "");
  const [closed, setClosed] = useKept<Group[]>("sessions:closed", []);
  const [pages, setPages] = useKept<Partial<Record<Group, number>>>("sessions:pages", {});
  const pins = usePins();
  const programs = useMemo(() => [...new Set((snap?.sessions ?? []).map(programOf))].sort(), [snap?.sessions]);
  const runs = useMemo(() => {
    const map = new Map<string, NonNullable<typeof snap>["runs"][number]>();
    for (const r of snap?.runs ?? []) if (r.sessionId && !map.has(r.sessionId)) map.set(r.sessionId, r);
    return map;
  }, [snap?.runs]);
  const search = useSessionSearch(q, snap?.projects);
  const deep = useTextSearch(q);

  const liveMap = useMemo(() => new Map((snap?.live ?? []).map((l) => [l.sessionId, l])), [snap?.live]);
  const pname = useMemo(() => new Map((snap?.projects ?? []).map((p) => [p.id, p.name])), [snap?.projects]);

  const kept = useMemo(() => {
    const startOfDay = new Date(now).setHours(0, 0, 0, 0);
    return (snap?.sessions ?? []).filter((s) => {
      if (program && programOf(s) !== program) return false;
      if (filter === "live" && !liveMap.has(s.id)) return false;
      if (filter === "today" && (s.lastAt ?? 0) < startOfDay) return false;
      if (filter === "week" && now - (s.lastAt ?? 0) > 7 * 86400e3) return false;
      return true;
    });
  }, [snap?.sessions, filter, now, liveMap, program]);
  const list = useMemo(() => kept.filter(search.match), [kept, search.match]);

  const groups = useMemo(() => sessionGroups(list, pins, liveMap, runs, now), [list, pins, liveMap, runs, now]);
  // При переносе между группами React монтирует новую кнопку. Возвращаем клавиатуру после события ядра.
  const moving = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const button = moving.current, id = button?.dataset.pin;
    if (!button || !id || button.isConnected) return;
    if (document.activeElement !== document.body) {
      moving.current = null;
      return;
    }
    const group = order.find((key) => groups[key].some((s) => s.id === id));
    if (group) {
      const row = groups[group].findIndex((s) => s.id === id);
      if (closed.includes(group)) return setClosed(closed.filter((key) => key !== group));
      if (row >= (pages[group] ?? PAGE)) return setPages({ ...pages, [group]: Math.ceil((row + 1) / PAGE) * PAGE });
      document.getElementById(button.id)?.focus();
    }
    moving.current = null;
  }, [groups, closed, pages, setClosed, setPages]);
  const counts = useMemo(() => {
    const ss = snap?.sessions ?? [];
    const startOfDay = new Date(now).setHours(0, 0, 0, 0);
    return {
      all: ss.length,
      live: liveMap.size,
      today: ss.filter((s) => (s.lastAt ?? 0) >= startOfDay).length,
      week: ss.filter((s) => now - (s.lastAt ?? 0) <= 7 * 86400e3).length,
    };
  }, [snap?.sessions, liveMap, now]);

  return (
    <div className="page">
      <Reveal className="page-head">
        <div>
          <h1 className="page-title">Сессии</h1>
          <p className="page-sub">
            {snap ? `${num(counts.all)} ${plural(counts.all, ["сессия", "сессии", "сессий"])} в истории, ${counts.live} открыто сейчас` : "Разговоры с агентами на этом компьютере"}
          </p>
        </div>
        <div className="toolbar">
          <Segmented
            value={filter}
            onChange={setFilter}
            ariaLabel="Какие сессии показать"
            items={[
              // До снимка чисел нет: ноль читался бы как «истории не осталось»
              { value: "all", label: "Все", count: snap ? counts.all : undefined },
              { value: "live", label: "Открытые", count: snap ? counts.live : undefined },
              { value: "today", label: "Сегодня", count: snap ? counts.today : undefined },
              { value: "week", label: "Неделя", count: snap ? counts.week : undefined },
            ]}
          />
          <label className="search">
            <Search />
            <input value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && q.trim() && startText(q)} placeholder="Название, промпт, проект" />
          </label>
        </div>
      </Reveal>
      <Reveal i={1}>
        <section className="card" onClickCapture={(e) => {
          moving.current = !e.detail && e.target instanceof Element ? e.target.closest<HTMLButtonElement>("button[data-pin]") : null;
        }}>
          {(program || programs.length > 1) && (
            <div className="sessions-program">
              <Segmented value={program} onChange={setProgram} ariaLabel="Программа"
                items={[{ value: "", label: "Все программы" }, ...programs.map((value) => ({ value, label: value }))]} />
              <span className="faint">{num(list.length)} из {num(counts.all)}</span>
            </div>
          )}
          {!snap ? (
            <SnapshotWait title="Сессии не загрузились">
              <div className="skel" style={{ height: 400 }} />
            </SnapshotWait>
          ) : counts.all === 0 ? (
            <div className="empty">
              <b>{snap.indexing.running ? "Собираю историю" : "Истории пока нет"}</b>
              {snap.indexing.running ? "Сессии появятся здесь, как только ядро их прочитает." : "Сессии Claude Code, Codex, Gemini (agy) и Antigravity появляются здесь сами после первого разговора."}
            </div>
          ) : list.length === 0 ? (
            <div className="empty">
              <b>{search.busy ? "Ищу…" : q.trim() ? "В названиях и крайних репликах этого нет" : "Ничего не нашлось"}</b>
              {search.failed ? "Искал только по названию и проекту: ядро не ответило. Измени запрос, чтобы повторить." : search.busy ? "Смотрю первые и последние реплики." : q.trim() ? "Поищи в тексте разговоров, смени слово или фильтр." : "Попробуй другой фильтр."}
            </div>
          ) : (
            order.map((key) => {
              const rows = groups[key];
              if (!rows.length) return null;
              const folded = closed.includes(key), shown = pages[key] ?? PAGE;
              return (
                <div className="session-group" key={key}>
                  <button type="button" className="session-fold" aria-expanded={!folded}
                    onClick={() => setClosed(folded ? closed.filter((k) => k !== key) : [...closed, key])}>
                    <ChevronRight size={15} /> {labels[key]} <span className="faint num">{num(rows.length)}</span>
                  </button>
                  {!folded && <>
                    <ul className="srows">
                      {rows.slice(0, shown).map((s) => (
                        <SessionRow key={s.id} s={s} live={liveMap.get(s.id)} project={pname.get(s.project)} window={ctxWindowOf(runs.get(s.id), snap)} now={now} />
                      ))}
                    </ul>
                    {rows.length > shown && (
                      <button type="button" className="btn btn-ghost srows-more" onClick={() => setPages({ ...pages, [key]: shown + PAGE })}>
                        Показаны {num(shown)} из {num(rows.length)} · показать ещё
                      </button>
                    )}
                  </>}
                </div>
              );
            })
          )}
        </section>
      </Reveal>
      {q.trim() && snap && counts.all > 0 && <TextResults q={q} s={deep} sessions={kept} names={pname} />}
    </div>
  );
}

/** Поиск по тексту: начинается по нажатию, найденное прибывает по ходу. Фильтр страницы действует и здесь. */
function TextResults({ q, s, sessions, names }: { q: string; s: TextSearch | null; sessions: SessionSummary[]; names: Map<string, string> }) {
  const byId = useMemo(() => new Map(sessions.map((x) => [x.id, x])), [sessions]);
  const rows = (s?.found ?? []).flatMap((f) => (byId.has(f.id) ? [{ f, s: byId.get(f.id)! }] : []));
  const aside = (s?.found.length ?? 0) - rows.length;
  const said = !s
    ? "Ищет все слова запроса в одной реплике владельца или агента"
    : s.state === "error"
      ? `Поиск прервался: ${s.error}`
      : s.state === "busy"
        ? `Ищу в разговорах… ${s.left ? `осталось ${num(s.left)}` : ""}`
        : `${rows.length ? `Нашлось в ${num(rows.length)} ${plural(rows.length, ["разговоре", "разговорах", "разговорах"])}` : "В тексте разговоров этого нет"}${s.state === "pause" ? `, не просмотрено ${num(s.left)}` : ""}`;
  return (
    <section className="card tfind">
      <div className="tfind-ask">
        {(!s || s.state === "pause" || s.state === "error") && (
          <button type="button" className="btn btn-sm" onClick={() => (s ? moreText() : startText(q))}>
            <Search /> {!s ? "Искать в тексте разговоров" : s.state === "error" ? "Продолжить" : "Искать дальше"}
          </button>
        )}
        <span className={s?.state === "error" ? "coral" : "faint"} role="status">
          {said}
          {aside > 0 && ` · под фильтр не подошло: ${num(aside)}`}
        </span>
      </div>
      {rows.length > 0 && (
        <ul className="tfind-list">
          {rows.map(({ f, s: x }) => (
            <li key={f.id}>
              <div className="tfind-head">
                <span className="tfind-title clip">{x.title}</span>
                <span className="faint">{names.get(x.project)}</span>
              </div>
              {f.places.map((p) => (
                <a key={p.t} className="tfind-hit" href={href.session(f.id, p.t)}>
                  <span className="faint">
                    {dayMonth(p.t)}, {hhmm(p.t)} · {p.who === "owner" ? "ты" : "агент"}
                  </span>
                  <span>{marks(p.cut, q).map((m, i) => (m.hit ? <mark key={i}>{m.text}</mark> : m.text))}</span>
                </a>
              ))}
              {f.more > 0 && <div className="tfind-more faint">и ещё {num(f.more)} {plural(f.more, ["место", "места", "мест"])} в этом разговоре</div>}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function SessionPin({ s }: { s: SessionSummary }) {
  const on = useStore((state) => state.snap?.settings?.pinnedSessions?.includes(s.id) ?? false);
  const title = on ? "Открепить" : "Закрепить";
  return (
    <button type="button" className="session-pin" id={`pin-${s.id}`} data-pin={s.id} aria-pressed={on} aria-label={title + " " + s.title} data-tip={title}
      onClick={() => void setPin(s.id, !on)}>
      {on ? <Pin size={15} fill="currentColor" /> : <Pin size={15} />}
    </button>
  );
}

export function SessionRow({ s, live, project, window, now, hideProject }: { s: SessionSummary; live?: Live | boolean; project?: string; window: number | null; now: number; hideProject?: boolean }) {
  const l = typeof live === "object" ? live : null;
  const state = l?.state ?? (live ? "turn" : null);
  const fresh = now - (l?.lastAt ?? s.lastAt ?? 0) < FRESH_TURN;
  const dot = state === "working" ? "dot-lime is-live" : state === "waiting" ? "dot-amber" : state === "turn" ? "dot-open" : "dot-none";
  return (
    <li className="session-line">
      <SessionPin s={s} />
      <a className="srow" href={href.session(s.id)}>
        <span className={`dot ${dot}`} data-tip={state === "working" ? "Работает" : state === "waiting" ? "Ждёт ответа" : state === "turn" ? (s.program || fresh ? "Ход завершён" : "Открыта, без движения") : undefined} />
        <span className="srow-main">
          <span className="clip srow-title">{s.title}</span>
          <span className="faint clip">
            {s.program && !s.messagesOnly && `${state === "working" ? (l?.doing ?? "Работает") : state === "waiting" ? "Ждёт ответа" : s.turn === "done" ? "Ход завершён" : s.turn === "aborted" ? "Ход прерван" : "Состояние неизвестно"} · `}
            {!hideProject && project ? `${project} · ` : ""}
            {s.prompts} {plural(s.prompts, ["промпт", "промпта", "промптов"])} · {num(s.replies)} {plural(s.replies, ["ответ", "ответа", "ответов"])}
            {s.subagents ? ` · ${s.subagents} ${plural(s.subagents, ["субагент", "субагента", "субагентов"])}` : ""}
          </span>
        </span>
        <span className="srow-model faint" title={s.model ? modelName(s.model) : undefined}>{s.model && modelName(s.model)}</span>
        <ContextBar tokens={s.context || null} window={s.program ? s.window ?? null : window} />
        <span className="srow-when faint num">{ago(s.lastAt, now)}</span>
      </a>
    </li>
  );
}
