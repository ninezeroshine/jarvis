// «Вернуть прошлый разговор» ведущего: кнопка с ценой или причина, почему сейчас нельзя, и карточка нового разговора.
import { ArrowUpRight, Loader2, Undo2 } from "lucide-react";
import { useState } from "react";
import { restoreLeadRun } from "../lib/leads.ts";
import { useStore } from "../lib/store.ts";
import type { RunItem } from "../lib/types.ts";
import { useJson } from "./primitives.tsx";

/** Кнопка возврата. Можно ли вернуть, решает ядро; вопрос повторяется, когда меняется состояние вкладки или самого разговора. */
export function ReturnTalk({ lead, from, ctx, label = "Вернуть прошлый разговор", onDone }: { lead: string; from: string; ctx: number; label?: string; onDone?: () => void }) {
  const [busy, setBusy] = useState(false);
  const state = useStore((s) => {
    const l = s.snap?.leads?.find((x) => x.id === lead);
    const of = (id?: string | null) => s.snap?.runs.find((r) => r.id === id);
    return [l?.runId, l?.model, of(l?.runId)?.status, of(l?.runId)?.pending, of(from)?.status, of(from)?.pending].join("|");
  });
  const { data, error, loading, reload } = useJson<{ why: string | null }>(`/api/leads/${encodeURIComponent(lead)}/restore?from=${encodeURIComponent(from)}&v=${encodeURIComponent(state)}`, true);
  const why = data?.why ?? null;
  const back = async () => {
    setBusy(true);
    const done = await restoreLeadRun(lead, from);
    setBusy(false);
    if (done) onDone?.();
    else reload();
  };
  if (error && !data)
    return (
      <>
        <span>Не удалось узнать, можно ли вернуть разговор: {error}.</span>
        <button type="button" className="btn btn-sm" onClick={reload}>
          Повторить
        </button>
      </>
    );
  return (
    <>
      <button type="button" className="btn btn-sm" disabled={busy || !data || !!why} onClick={() => void back()}>
        {busy || (loading && !data) ? <Loader2 size={13} className="spin" /> : <ArrowUpRight size={13} />} {label}
      </button>
      <span className="th-return-note" role="status">
        {why ?? `Написанное в нынешнем разговоре придёт туда пересказом.${ctx >= 1000 ? ` Первый ход перечитает его целиком: ${Math.round(ctx / 1000)} тыс. токенов.` : ""}`}
      </span>
    </>
  );
}

/** Начат новый разговор: прошлый сохранён, вернуть его можно в любой момент, пока этот разговор — текущий. */
export function PastCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "past" }> }) {
  const current = useStore((s) => s.snap?.leads?.find((l) => l.id === it.lead)?.runId === runId);
  return (
    <div className="th-handoff th-past">
      <div className="th-handoff-head">
        <Undo2 size={13} aria-hidden />
        <span>Начат новый разговор. Прошлый сохранён: «{it.title}»</span>
      </div>
      <div className="th-handoff-foot">
        {it.restored ? <span>Прошлый разговор возвращён</span> : current && <ReturnTalk lead={it.lead} from={it.from} ctx={it.ctx} />}
        <a href={`#/r/${it.from}`}>Прочитать</a>
      </div>
    </div>
  );
}

/** В ленте только карточка о прошлом разговоре: экран показывает её над приветствием. Иначе — null. */
export function onlyPast(items: RunItem[] | undefined) {
  const it = items?.length === 1 ? items[0]! : null;
  return it?.k === "past" ? it : null;
}
