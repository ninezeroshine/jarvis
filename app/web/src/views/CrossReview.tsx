import { RotateCw } from "lucide-react";
import { useState } from "react";
import { post, useModels } from "../lib/control.ts";
import { modelName } from "../lib/format.ts";
import { useStore } from "../lib/store.ts";
import { LoadError, useJson } from "../ui/primitives.tsx";

interface Check {
  title: string;
  model: string | null;
  why: string | null;
  stale: boolean;
  noFiles?: boolean;
  review: null | { id: string; busy: boolean; status: string; waitingFor: string | null; model: string; report: string; revision: string; shortened: boolean; verdict: string | null; error: string | null };
}

export function CrossReview({ id, resultId }: { id: string; resultId: string }) {
  const models = useModels();
  const finished = useStore(s => s.snap?.runs.find(run => run.id === id)?.long?.phase === "finished");
  // В каталоге встречаются оба разделителя между версией и названием серии.
  const displayName = (id: string) => (models.find(m => m.value === id)?.label ?? modelName(id)).replace(/^(.*\d)-(\p{Lu}\p{L}*)$/u, "$1 $2");
  // Когда приёмщик закончит, снимок запусков обновится даже на странице автора.
  const state = useStore(s => s.snap?.runs.filter(r => r.checksResult?.runId === id && r.checksResult.resultId === resultId)
    .map(r => r.id + r.status + (r.outcome?.id ?? "")).join("-"));
  const url = `/api/runs/${id}/`;
  const { data, error, reload, loading } = useJson<Check>(url + `cross-review?result=${resultId}&v=${state ?? ""}`, true);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const r = data?.review;
  const send = async (back: boolean) => {
    setBusy(true);
    setProblem("");
    try {
      await post(url + (back ? "return-findings" : "cross-review"), { resultId, ...(back ? { reviewId: r?.id, revision: r?.revision } : {}) });
      if (!back) reload();
    } catch (e) {
      setProblem((e as Error).message);
      reload();
    } finally {
      setBusy(false);
    }
  };
  if (error) return <LoadError title="Приёмка недоступна" error={error} onRetry={reload} className="review-result" />;
  if (!data) return loading ? <span className="faint">Проверяю доступность приёмки…</span> : null;
  const reason = data.stale ? "Файлы изменились после отчёта. Попроси исполнителя сверить результат." : data.why;
  const brief = data.noFiles ? "Нет правок в журнале" : data.stale ? "Файлы изменились"
    : reason?.startsWith("Включи ") ? `${data.title} выключен` : reason;
  if (!r && reason) return <div className="review-off" role="status">
    <span title={reason}>Приёмка · {problem || brief}</span>
    <button className="btn btn-ghost btn-icon btn-sm" aria-label="Обновить доступность приёмки" disabled={loading} onClick={() => { setProblem(""); reload(); }}><RotateCw /></button>
  </div>;
  return <section className="review-result" aria-live="polite">
    <div className="card-title">Приёмка · {data.title}</div>
    {r && <>
      <a className="link" href={`#/r/${r.id}`}>{r.status === "waiting" ? "Ждёт решения" : r.status === "queued" ? "В очереди" : r.busy ? "Проверка идёт" : "Открыть проверку"} · {displayName(r.model)}</a>
      {r.waitingFor && <span className="amber">{r.waitingFor}</span>}
      {r.verdict && <strong>{r.verdict}</strong>}
      {!r.busy && !r.verdict && <span className="amber">{r.error || "Нет однозначного вердикта"}</span>}
      {r.report && <div style={{ whiteSpace: "pre-wrap", maxHeight: 300, overflow: "auto", fontSize: 14 }}>{r.verdict ? r.report.split("\n").slice(1).join("\n").trim() || r.report : r.report}</div>}
    </>}
    {!r?.busy && !r?.verdict && <>
      <span className="faint">{data.model && displayName(data.model) + " · "}Только чтение. Получит задачу, отчёт, список файлов и дифф.</span>
      <button className="btn" disabled={busy || loading || !!reason} onClick={() => send(false)}>{busy ? "Запускаю…" : "Проверить другой моделью"}</button>
      {reason && <span className="amber">{reason}</span>}
      {data.why && <button className="btn btn-ghost" disabled={loading} onClick={reload}>Обновить доступность</button>}
    </>}
    {r?.verdict && data.stale && <span className="amber">{reason}</span>}
    {r?.shortened && !finished && r.verdict !== "вливать" && <span className="amber">Исполнителю уйдёт сокращённый отчёт. Здесь видны все находки.</span>}
    {r?.verdict && r.verdict !== "вливать" && !data.stale &&
      (finished ? <span className="faint">Долгая работа завершена. Для исправлений перенеси находки в новую сессию.</span> :
      <button className="btn" disabled={busy || loading} onClick={() => send(true)}>{busy ? "Отправляю…" : "Отдать правки исполнителю"}</button>)}
    {problem && <span className="coral" role="alert">{problem}</span>}
  </section>;
}
