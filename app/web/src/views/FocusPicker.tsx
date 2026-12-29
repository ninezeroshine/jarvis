// Быстрый пикер «В фокусе»: за 15 секунд отметить 5–8 своих главных проектов, а остальной шум убрать в архив.
import { AnimatePresence, motion } from "motion/react";
import { Archive, Check, Pause, Search, Sparkles, Star, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectStatus } from "../lib/types.ts";
import { setProjectStatuses, setUi, useUi } from "../lib/control.ts";
import { popOpen } from "../lib/layers.ts";
import { touch } from "../lib/phone.ts";
import { announce, useStore } from "../lib/store.ts";
import { ago, plural } from "../lib/format.ts";
import { ease, useNow } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";

const MONTH = 30 * 86400e3;

export function FocusPicker() {
  const open = useUi((s) => s.focusPicker);
  const projects = useStore((s) => s.snap?.projects);
  const now = useNow(60e3);
  const [q, setQ] = useState("");
  const [onlyRelevant, setOnlyRelevant] = useState(true);
  const [draft, setDraft] = useState<Record<string, ProjectStatus>>({});
  const [saving, setSaving] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);

  const docs = useMemo(() => (projects ?? []).filter((p) => p.kind === "documents"), [projects]);

  useEffect(() => {
    if (!open) return;
    const init: Record<string, ProjectStatus> = {};
    for (const p of docs) init[p.id] = p.status;
    setDraft(init);
    setQ("");
    if (!touch()) requestAnimationFrame(() => searchRef.current?.focus());
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !popOpen() && setUi({ focusPicker: false });
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  const statusOf = (id: string, fallback: ProjectStatus): ProjectStatus => draft[id] ?? fallback;

  const list = useMemo(() => {
    const needle = q.trim().toLowerCase();
    return docs
      .filter((p) => {
        const st = statusOf(p.id, p.status);
        if (onlyRelevant && !needle && st !== "pinned" && !p.hasProjectMd && !p.sessions && !p.git) return false;
        return !needle || `${p.name} ${p.brief?.now ?? ""} ${p.about ?? ""}`.toLowerCase().includes(needle);
      })
      .sort((a, b) => {
        const rank = (s: ProjectStatus) => (s === "pinned" ? 0 : s === "active" ? 1 : s === "paused" ? 2 : 3);
        return rank(statusOf(a.id, a.status)) - rank(statusOf(b.id, b.status)) || (b.lastAt ?? 0) - (a.lastAt ?? 0);
      });
  }, [docs, draft, q, onlyRelevant]);

  const changes = useMemo(() => {
    const out: Record<string, ProjectStatus> = {};
    for (const p of docs) {
      const next = statusOf(p.id, p.status);
      if (next !== p.status) out[p.id] = next;
    }
    return out;
  }, [docs, draft]);

  const pinnedCount = useMemo(() => docs.filter((p) => statusOf(p.id, p.status) === "pinned").length, [docs, draft]);
  const archivedCount = useMemo(() => docs.filter((p) => statusOf(p.id, p.status) === "archived").length, [docs, draft]);
  const changeCount = Object.keys(changes).length;

  const archiveStale = () => {
    const next = { ...draft };
    let n = 0;
    for (const p of docs) {
      const cur = next[p.id] ?? p.status;
      if (cur === "pinned" || cur === "paused" || cur === "archived") continue;
      const old = !p.lastAt || now - p.lastAt > MONTH;
      if (old) {
        next[p.id] = "archived";
        n++;
      }
    }
    setDraft(next);
    if (n > 0) announce({ tone: "plain", title: `Отмечено в архив: ${n}`, detail: "Нажми «Сохранить», чтобы применить" });
  };

  const save = async () => {
    if (!changeCount) {
      setUi({ focusPicker: false });
      return;
    }
    setSaving(true);
    const res = await setProjectStatuses(changes);
    setSaving(false);
    if (res) {
      announce({ tone: "lime", title: "Список проектов обновлён", detail: `В фокусе: ${pinnedCount}, в архиве: ${archivedCount}` });
      setUi({ focusPicker: false });
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div className="modal-back" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} onMouseDown={() => setUi({ focusPicker: false })}>
          <motion.div
            className="modal fp-modal"
            role="dialog"
            aria-label="Настройка проектов в фокусе"
            initial={{ opacity: 0, y: 12, scale: 0.985, filter: "blur(6px)" }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
            exit={{ opacity: 0, y: 8, scale: 0.99, filter: "blur(4px)" }}
            transition={{ duration: 0.24, ease }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <div className="modal-head">
              <div>
                <h2>Мои проекты в фокусе</h2>
                <p className="faint" style={{ fontSize: "var(--t-12)", marginTop: 2 }}>
                  Отметь звёздочкой 5–8 главных проектов — Джарвис и главный экран будут держаться на них.
                </p>
              </div>
              <button className="btn btn-ghost btn-icon" onClick={() => setUi({ focusPicker: false })} aria-label="Закрыть">
                <X />
              </button>
            </div>

            <div className="fp-bar">
              <label className="search fp-search">
                <Search />
                <input ref={searchRef} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Найти папку…" />
              </label>
              <button className={`chip ${onlyRelevant ? "chip-lime" : ""}`} onClick={() => setOnlyRelevant(!onlyRelevant)}>
                {onlyRelevant ? "С работой и картой" : `Все папки (${docs.length})`}
              </button>
              <button className="btn btn-ghost btn-sm" onClick={archiveStale} data-tip-below data-tip-end data-tip="Пометить в архив все незакреплённые папки без активности больше 30 дней">
                <Archive size={13} /> Старые → в архив
              </button>
            </div>

            <div className="fp-list">
              {list.map((p) => {
                const st = statusOf(p.id, p.status);
                const setSt = (s: ProjectStatus) => setDraft((d) => ({ ...d, [p.id]: s }));
                return (
                  <div key={p.id} className={`fp-row is-${st}`}>
                    <div className="fp-info">
                      <span className="fp-name clip">{p.name}</span>
                      <span className="faint clip fp-sub">
                        {p.brief?.now ?? p.about ?? (p.sessions ? `${p.sessions} ${plural(p.sessions, ["сессия", "сессии", "сессий"])}` : "без сессий")}
                        {p.lastAt ? ` · ${ago(p.lastAt, now)}` : ""}
                      </span>
                    </div>
                    <div className="fp-pills" role="group" aria-label={`Статус ${p.name}`}>
                      <button className={`fp-pill ${st === "pinned" ? "is-pinned" : ""}`} onClick={() => setSt(st === "pinned" ? "active" : "pinned")} data-tip="В фокусе ★">
                        <Star size={12} /> Фокус
                      </button>
                      <button className={`fp-pill ${st === "active" ? "is-active" : ""}`} onClick={() => setSt("active")}>
                        Обычный
                      </button>
                      <button className={`fp-pill ${st === "paused" ? "is-paused" : ""}`} onClick={() => setSt("paused")} data-tip="На паузе">
                        <Pause size={12} />
                      </button>
                      <button className={`fp-pill ${st === "archived" ? "is-archived" : ""}`} onClick={() => setSt("archived")} data-tip-end data-tip="В архив">
                        <Archive size={12} />
                      </button>
                    </div>
                  </div>
                );
              })}
              {list.length === 0 &&
                (projects ? (
                  <div className="empty">{docs.length ? "Ничего не нашлось." : "Проектов пока нет: ядро ищет их в папке проектов."}</div>
                ) : (
                  <SnapshotWait title="Проекты не загрузились">
                    <div className="empty" role="status">
                      Загружаю проекты…
                    </div>
                  </SnapshotWait>
                ))}
            </div>

            <div className="fp-foot">
              <span className="faint num" style={{ fontSize: "var(--t-12)" }}>
                <Sparkles size={12} style={{ display: "inline", verticalAlign: "-2px", marginRight: 5 }} />
                В фокусе: <b>{pinnedCount}</b> · В архиве: {archivedCount}
                {changeCount ? ` · изменений: ${changeCount}` : ""}
              </span>
              <div className="dcard-actions" style={{ marginTop: 0 }}>
                <button className="btn btn-ghost" onClick={() => setUi({ focusPicker: false })}>
                  Отмена
                </button>
                <button className="btn btn-primary" onClick={() => void save()} disabled={saving}>
                  <Check /> {changeCount ? `Сохранить (${changeCount})` : "Готово"}
                </button>
              </div>
            </div>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
