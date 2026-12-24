// Все сессии: живые сверху, поиск по названию и первому промпту.
import { Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { Live, SessionSummary } from "../lib/types.ts";
import { ago, modelName, num, plural } from "../lib/format.ts";
import { href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { ContextBar } from "../ui/meters.tsx";
import { FRESH_TURN, sessionWindow } from "../lib/derive.ts";
import { Reveal, Segmented, useNow } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";

type Filter = "all" | "live" | "today" | "week";

/** Строк за раз: тысячи строк с приборами заметно тормозят набор в поиске. */
const PAGE = 400;

export function Sessions() {
  const snap = useStore((s) => s.snap);
  const now = useNow(30e3);
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const [shown, setShown] = useState(PAGE);

  const liveMap = useMemo(() => new Map((snap?.live ?? []).map((l) => [l.sessionId, l])), [snap?.live]);
  const pname = useMemo(() => new Map((snap?.projects ?? []).map((p) => [p.id, p.name])), [snap?.projects]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const startOfDay = new Date(now).setHours(0, 0, 0, 0);
    return (snap?.sessions ?? []).filter((s) => {
      if (filter === "live" && !liveMap.has(s.id)) return false;
      if (filter === "today" && (s.lastAt ?? 0) < startOfDay) return false;
      if (filter === "week" && now - (s.lastAt ?? 0) > 7 * 86400e3) return false;
      return !needle || `${s.title} ${s.firstPrompt ?? ""} ${pname.get(s.project) ?? ""}`.toLowerCase().includes(needle);
    });
  }, [snap?.sessions, filter, q, now, liveMap, pname]);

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
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Название, промпт, проект" />
          </label>
        </div>
      </Reveal>
      <Reveal i={1}>
        <section className="card">
          {!snap ? (
            <SnapshotWait title="Сессии не загрузились">
              <div className="skel" style={{ height: 400 }} />
            </SnapshotWait>
          ) : counts.all === 0 ? (
            <div className="empty">
              <b>{snap.indexing.running ? "Собираю историю" : "Истории пока нет"}</b>
              {snap.indexing.running ? "Сессии появятся здесь, как только ядро их прочитает." : "Сессии Claude Code — из терминала, десктопа и панели — появляются здесь сами после первого разговора."}
            </div>
          ) : list.length === 0 ? (
            <div className="empty">
              <b>Ничего не нашлось</b>
              Попробуй другое слово или фильтр.
            </div>
          ) : (
            <>
              <ul className="srows">
                {list.slice(0, shown).map((s) => (
                  <SessionRow key={s.id} s={s} live={liveMap.get(s.id)} project={pname.get(s.project)} window={sessionWindow(s.id, snap)} now={now} />
                ))}
              </ul>
              {list.length > shown && (
                <button type="button" className="btn btn-ghost srows-more" onClick={() => setShown(shown + PAGE)}>
                  Показаны {num(shown)} из {num(list.length)} · показать ещё
                </button>
              )}
            </>
          )}
        </section>
      </Reveal>
    </div>
  );
}

export function SessionRow({ s, live, project, window, now, hideProject }: { s: SessionSummary; live?: Live | boolean; project?: string; window: number | null; now: number; hideProject?: boolean }) {
  const l = typeof live === "object" ? live : null;
  const state = l?.state ?? (live ? "turn" : null);
  // Янтарь — только если ход завершён недавно: тот же порог, что у острова и мостика.
  const fresh = now - (l?.lastAt ?? s.lastAt ?? 0) < FRESH_TURN;
  const dot = state === "working" ? "dot-lime is-live" : state === "turn" ? (fresh ? "dot-amber" : "dot-open") : "dot-none";
  return (
    <li>
      <a className="srow" href={href.session(s.id)}>
        <span className={`dot ${dot}`} data-tip={state === "working" ? "Работает" : state === "turn" ? (fresh ? "Ждёт твоего ответа" : "Открыта, без движения") : undefined} />
        <span className="srow-main">
          <span className="clip srow-title">{s.title}</span>
          <span className="faint clip">
            {!hideProject && project ? `${project} · ` : ""}
            {s.prompts} {plural(s.prompts, ["промпт", "промпта", "промптов"])} · {num(s.replies)} {plural(s.replies, ["ответ", "ответа", "ответов"])}
            {s.subagents ? ` · ${s.subagents} ${plural(s.subagents, ["субагент", "субагента", "субагентов"])}` : ""}
          </span>
        </span>
        <span className="srow-model faint">{modelName(s.model)}</span>
        <ContextBar tokens={s.context || null} window={window} />
        <span className="srow-when faint num">{ago(s.lastAt, now)}</span>
      </a>
    </li>
  );
}
