// Карточка черновика правок от консультанта. Консультант файлов не менял: он вернул правки данными, ядро собрало
// из них патч. В папку проекта патч попадает только кликом владельца по этой карточке — поэтому до клика здесь
// видно всё: какие файлы, дифф каждого, что из них запускает код, в какой проект и сколько файлов ляжет.
// Исход клика остаётся на карточке: применено, не легло (проект изменился — и почему), откачено, отклонено.
import { AnimatePresence, motion } from "motion/react";
import { Check, ChevronDown, FilePen, Loader2, Paperclip, TriangleAlert, Undo2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { decideDraft, fetchDraft } from "../lib/control.ts";
import { rawUrl } from "../lib/attachments.ts";
import { plural } from "../lib/format.ts";
import type { DraftFileView, DraftView, RunItem } from "../lib/types.ts";
import { CardShell, Closed } from "./cards.tsx";
import { ease } from "./primitives.tsx";

type Item = Extract<RunItem, { k: "draft" }>;
type Action = "apply" | "revert" | "decline";

const KIND = { create: "новый", modify: "правка", delete: "удаляется" } as const;
const filesText = (n: number) => `${n} ${plural(n, ["файл", "файла", "файлов"])}`;

function Diff({ text }: { text: string }) {
  return (
    <pre className="draft-diff mono">
      {text.split("\n").map((line, i) => {
        const head = line.startsWith("+++") || line.startsWith("---");
        const tone = head ? "dl-head" : line.startsWith("@@") ? "dl-hunk" : line.startsWith("+") ? "dl-add" : line.startsWith("-") ? "dl-del" : "";
        return (
          <span key={i} className={tone}>
            {line || " "}
          </span>
        );
      })}
    </pre>
  );
}

/** Файлы черновика; дифф читается у ядра при первом раскрытии и дальше хранится, пока карточка на экране. */
function Files({ id, files }: { id: string; files: DraftFileView[] }) {
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [view, setView] = useState<DraftView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const wanted = open.size > 0;
  useEffect(() => {
    if (!wanted || view || loading || error) return;
    setLoading(true);
    fetchDraft(id)
      .then(setView, (e: Error) => setError(e.message))
      .finally(() => setLoading(false));
  }, [wanted, view, loading, error, id]);
  const toggle = (path: string) =>
    setOpen((prev) => {
      const next = new Set(prev);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  const all = open.size === files.length;
  return (
    <div className="draft-files">
      <div className="draft-stat">
        <span>
          {filesText(files.length)} · <span className="draft-plus">+{files.reduce((n, f) => n + f.added, 0)}</span> <span className="draft-minus">−{files.reduce((n, f) => n + f.removed, 0)}</span>
        </span>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(all ? new Set() : new Set(files.map((f) => f.path)))} aria-expanded={all}>
          <ChevronDown size={12} className={all ? "is-flipped" : ""} /> {all ? "Свернуть дифф" : "Показать весь дифф"}
        </button>
      </div>
      {files.map((f) => {
        const isOpen = open.has(f.path);
        const diff = view?.files.find((x) => x.path === f.path)?.diff;
        return (
          <div key={f.path}>
            <button type="button" className="draft-file" onClick={() => toggle(f.path)} aria-expanded={isOpen}>
              <ChevronDown size={13} className={`faint ${isOpen ? "is-flipped" : ""}`} />
              <span className="mono clip">{f.path}</span>
              {f.flag && (
                <span className="draft-flag" data-tip={`Этот файл что-то запускает или управляет агентами: ${f.flag}. Прочитай его дифф внимательно.`}>
                  <TriangleAlert size={12} /> {f.flag}
                </span>
              )}
              <span className="draft-file-kind">{KIND[f.kind]}</span>
              <span className="mono draft-plus">+{f.added}</span>
              <span className="mono draft-minus">−{f.removed}</span>
            </button>
            <AnimatePresence initial={false}>
              {isOpen && (
                <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }} style={{ overflow: "hidden" }}>
                  {diff !== undefined ? (
                    <Diff text={diff} />
                  ) : error ? (
                    <p className="draft-problem">
                      Дифф не прочитан: {error}{" "}
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setError(null)}>
                        Повторить
                      </button>
                    </p>
                  ) : (
                    <p className="dcard-closed">
                      <Loader2 size={13} className="spin" /> читаю дифф…
                    </p>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        );
      })}
    </div>
  );
}

export function DraftCard({ it }: { it: Item }) {
  const [busy, setBusy] = useState<Action | null>(null);
  // Пока запрос в пути, кнопки неактивны и на нажатой крутится индикатор; исход приходит событием ленты и остаётся на карточке
  const act = (action: Action) => {
    if (busy) return;
    setBusy(action);
    void decideDraft(it.id, action).finally(() => setBusy(null));
  };
  const files = it.files ?? [];
  const waits = it.state === "ready" || it.state === "reverted";
  const tone = waits ? "amber" : it.state === "running" ? "lime" : "plain";
  const flagged = files.filter((f) => f.flag);
  return (
    <CardShell tone={tone} state={waits || it.state === "running" ? "open" : it.state} icon={<FilePen size={15} />} title={`Черновик правок · ${it.title}`} meta={<span className="chip">{it.project}</span>}>
      <p className="dcard-task">{it.task}</p>
      {it.state === "running" && (
        <p className="dcard-closed">
          <Loader2 size={13} className="spin" /> {it.title} читает копию проекта без секретов и готовит правки{it.effort ? ` · мышление ${it.effort}` : ""}. Файлы проекта не меняются.
        </p>
      )}
      {it.state === "failed" && (
        <>
          <Closed text="Черновик не собран — в проекте ничего не изменилось" tone="coral" />
          {it.error && <p className="dcard-why">{it.error}</p>}
        </>
      )}
      {files.length > 0 && (
        <>
          {it.summary && (
            <p className="dcard-why">
              {it.title}: {it.summary}
            </p>
          )}
          <Files id={it.id} files={files} />
          {flagged.length > 0 && waits && (
            <p className="draft-problem">
              <TriangleAlert size={13} /> Среди правок есть файлы, которые запускают код или управляют агентами: {flagged.map((f) => f.path).join(", ")}. Код консультант не запускал и не проверял.
            </p>
          )}
        </>
      )}
      {it.state === "reverted" && <Closed text="Откачено: файлы проекта возвращены к виду до применения. Черновик можно применить снова" />}
      {it.problem && (
        <p className="draft-problem" role="status">
          <TriangleAlert size={13} /> {it.problem}
        </p>
      )}
      {waits && (
        <>
          <div className="dcard-actions">
            <button className="btn btn-primary" disabled={!!busy} onClick={() => act("apply")}>
              {busy === "apply" ? <Loader2 className="spin" /> : <Check />} Применить в проект {it.project} · {filesText(files.length)}
            </button>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => act("decline")}>
              {busy === "decline" ? <Loader2 className="spin" /> : <X />} Отклонить
            </button>
            {it.patch && (
              <a className="btn btn-ghost" href={rawUrl(it.patch.id)} target="_blank" rel="noreferrer" data-tip="Патч целиком одним текстом">
                <Paperclip /> {it.patch.name}
              </a>
            )}
          </div>
          <p className="dcard-why">
            «Применить» запишет {filesText(files.length)} в рабочую папку проекта {it.project}, без коммита. Если после снимка в этих файлах что-то изменилось, ядро откажет и не тронет ни один файл. Применённое можно откатить.
          </p>
        </>
      )}
      {it.state === "applied" && (
        <div className="dcard-actions">
          <Closed text={`Применено: ${filesText(files.length)} записано в проект ${it.project}, коммита нет`} tone="lime" />
          <button className="btn btn-ghost btn-sm" disabled={!!busy} onClick={() => act("revert")} data-tip="Вернуть эти файлы к виду до применения. Если их меняли после, ядро откажет и ничего не тронет.">
            {busy === "revert" ? <Loader2 className="spin" /> : <Undo2 />} Откатить
          </button>
        </div>
      )}
      {it.state === "declined" && <Closed text="Отклонено: в проект ничего не записано" />}
    </CardShell>
  );
}
