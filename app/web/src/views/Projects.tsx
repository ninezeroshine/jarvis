// Проекты: все папки в папке проектов и места вне её, где были сессии.
import { Brain, FileText, GitBranch, ScrollText, Search, SlidersHorizontal, Star } from "lucide-react";
import { useMemo } from "react";
import type { ProjectSummary } from "../lib/types.ts";
import { openFocusPicker } from "../lib/control.ts";
import { ago, plural } from "../lib/format.ts";
import { useKept } from "../lib/place.ts";
import { href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { Weeks } from "../ui/meters.tsx";
import { Reveal, Segmented, useNow } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";
import { MenuButton, menuProps } from "../ui/ContextMenu.tsx";

type Filter = "all" | "map" | "active" | "archived" | "outside";
const WEEK = 7 * 86400e3;

export function Projects() {
  const projects = useStore((s) => s.snap?.projects);
  const now = useNow(60e3);
  const [filter, setFilter] = useKept<Filter>("projects:filter", "all");
  const [q, setQ] = useKept("projects:q", "");

  const counts = useMemo(() => {
    const p = projects ?? [];
    return {
      all: p.filter((x) => x.kind === "documents" && x.status !== "archived").length,
      map: p.filter((x) => x.hasProjectMd && x.status !== "archived").length,
      active: p.filter((x) => x.status !== "archived" && (x.status === "pinned" || (x.lastAt && now - x.lastAt < WEEK))).length,
      archived: p.filter((x) => x.status === "archived").length,
      outside: p.filter((x) => x.kind !== "documents" && x.status !== "archived").length,
    };
  }, [projects, now]);

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return (projects ?? []).filter((p) => {
      if (filter === "archived") {
        if (p.status !== "archived") return false;
      } else {
        if (p.status === "archived") return false;
        if (filter === "all" && p.kind !== "documents") return false;
        if (filter === "map" && !p.hasProjectMd) return false;
        if (filter === "active" && !(p.status === "pinned" || (p.lastAt && now - p.lastAt < WEEK))) return false;
        if (filter === "outside" && p.kind === "documents") return false;
      }
      return !needle || `${p.name} ${p.about ?? ""} ${p.where ?? ""} ${p.group ?? ""}`.toLowerCase().includes(needle);
    });
  }, [projects, filter, q, now]);

  // До снимка чисел нет: ноль читался бы как «проектов не осталось»
  const known = (n: number) => (projects ? n : undefined);
  const segItems: { value: Filter; label: string; count?: number }[] = [
    { value: "all", label: "Живые", count: known(counts.all) },
    { value: "active", label: "Ключевые и активные", count: known(counts.active) },
    { value: "map", label: "С картой", count: known(counts.map) },
    ...(counts.archived > 0 || filter === "archived" ? [{ value: "archived" as const, label: "Архив", count: counts.archived }] : []),
    { value: "outside", label: "В других местах", count: known(counts.outside) },
  ];

  return (
    <div className="page">
      <Reveal className="page-head">
        <div>
          <h1 className="page-title">Проекты</h1>
          <p className="page-sub">
            {projects
              ? `${counts.all} ${plural(counts.all, ["живой проект", "живых проекта", "живых проектов"])}, у ${counts.map} есть карта${counts.archived ? `, ${counts.archived} в архиве` : ""}`
              : "Папки проектов и места, где работали агенты"}
          </p>
        </div>
        <div className="toolbar">
          <Segmented value={filter} onChange={setFilter} items={segItems} ariaLabel="Какие проекты показать" />
          <label className="search">
            <Search />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Найти проект" />
          </label>
          <button className="btn btn-sm" onClick={openFocusPicker} data-tip-below data-tip-end data-tip="Быстро выбрать 5–8 главных проектов и убрать лишние папки в архив">
            <SlidersHorizontal size={13} /> Разобрать
          </button>
        </div>
      </Reveal>
      {!projects ? (
        <SnapshotWait className="card" title="Проекты не загрузились">
          <div className="cards">{Array.from({ length: 9 }, (_, i) => <div key={i} className="card skel" style={{ height: 150 }} />)}</div>
        </SnapshotWait>
      ) : projects.length === 0 ? (
        <div className="card empty">
          <b>Проектов пока нет</b>
          Они появятся здесь сами: ядро смотрит папку проектов и места, где работали агенты.
        </div>
      ) : list.length === 0 ? (
        <div className="card empty">
          <b>Ничего не нашлось</b>
          {q ? "Попробуй другое слово или сбрось фильтр." : "В этом фильтре пока пусто."}
        </div>
      ) : (
        <div className="cards" key={filter}>
          {list.map((p, i) => (
            <Reveal key={p.id} i={i}>
              <ProjectCard p={p} now={now} />
            </Reveal>
          ))}
        </div>
      )}
    </div>
  );
}

function ProjectCard({ p, now }: { p: ProjectSummary; now: number }) {
  // «Коротко» пишет программа, которой может не быть: карточка говорит, чего оно ждёт (слова ядра, до двоеточия)
  const waiting = useStore((s) => s.snap?.settings?.briefs?.waiting ?? null);
  return (
    <div className="menu-host pcard-host" {...menuProps("project", p)}>
      <a className="card pcard" href={href.project(p.id)}>
        <div className="pcard-head">
          <span className="pcard-name clip">
            {p.status === "pinned" && <Star size={13} className="lime" style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }} />}
            {p.name}
          </span>
          {p.status === "paused" ? (
            <span className="chip chip-ghost">пауза</span>
          ) : p.status === "archived" ? (
            <span className="chip chip-ghost">архив</span>
          ) : p.stage ? (
            <span className="chip chip-ghost">этап {p.stage[0]}/{p.stage[1]}</span>
          ) : null}
        </div>
        {p.group && <div className="pcard-group faint clip mono">{p.group}</div>}
        <p className={`pcard-text clip-2 ${p.brief?.now || p.where || p.about ? "" : "faint"}`}>
          {p.brief?.now ?? p.where ?? p.about ?? (!p.sessions ? "В истории сессий этой папки пока пусто." : waiting ? `Карты нет — «коротко» ${waiting.split(":")[0]}.` : "Карты нет — Джарвис напишет «коротко» по истории.")}
        </p>
        {(p.stage || p.stages.length > 0) && (
          <div className="pcard-stages" aria-label={p.stage ? `Этап ${p.stage[0]} из ${p.stage[1]}` : "Этапы"}>
            {Array.from({ length: p.stage?.[1] ?? p.stages.length }, (_, i) => (
              <span key={i} className={!p.stage ? "" : i + 1 < p.stage[0] ? "done" : i + 1 === p.stage[0] ? "now" : ""} />
            ))}
          </div>
        )}
        {(p.brief?.you && !/^ничего/i.test(p.brief.you)) || p.stale ? (
          <div className="pcard-flags">
            {p.brief?.you && !/^ничего/i.test(p.brief.you) && <span className="chip chip-amber clip" data-tip={p.brief.you}>от тебя: {p.brief.you}</span>}
            {p.stale && <span className="chip" data-tip="После последней правки PROJECT.md было много работы">карта отстала</span>}
          </div>
        ) : null}
        <div className="pcard-foot">
          <span className="pcard-badges">
            {p.hasProjectMd && <span className="pcard-badge" data-tip="PROJECT.md"><FileText size={14} /></span>}
            {p.hasClaudeMd && <span className="pcard-badge" data-tip="CLAUDE.md"><ScrollText size={14} /></span>}
            {p.hasMemory && <span className="pcard-badge" data-tip="Память Claude Code"><Brain size={14} /></span>}
            {p.git?.branch && (
              <span className="pcard-branch" data-tip="Ветка git">
                <GitBranch size={13} />
                <span className="clip">{p.git.branch}</span>
              </span>
            )}
          </span>
          <span className="pcard-meta">
            <Weeks weeks={p.weeks} />
            <span className="faint num">
              {p.sessions ? `${p.sessions} · ` : ""}
              {ago(p.lastAt, now)}
            </span>
          </span>
        </div>
      </a>
      <MenuButton kind="project" subject={p} label={p.name} />
    </div>
  );
}
