import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { History, X } from "lucide-react";
import { post } from "../lib/control.ts";
import { href } from "../lib/router.ts";
import "./rewind.css";

interface Review {
  rows: { name: string; action: string; skip?: boolean; result?: "made" | "kept" | "changed" }[];
  journalOnly?: boolean;
  stamp?: string;
  issue?: string;
  undo?: string;
}

const outcome = { made: "Возвращён", kept: "Не изменён", changed: "На диске другая версия" };
const title = "Вернуть файлы к этому месту";

export function Rewind({ runId, item, uuid, open, setOpen, supported }: {
  runId: string; item: string; uuid?: string; open: boolean; setOpen: (open: boolean) => void; supported: boolean;
}) {
  if (!supported)
    return <a className="th-user-btn rewind-link" href={href.changes(runId)} data-tip="Вернуть файл или фрагмент" aria-label="Изменения"><History size={12} /> Изменения</a>;
  return <>
    <button className="th-user-btn" type="button" onClick={() => setOpen(true)} data-tip={title} aria-label={title}><History size={13} /></button>
    {open && createPortal(<ReviewDialog id={runId} item={item} known={!!uuid} close={() => setOpen(false)} />, document.body)}
  </>;
}

function ReviewDialog({ id, item, known, close }: { id: string; item: string; known: boolean; close: () => void }) {
  const [data, setData] = useState<Review>();
  const [busy, setBusy] = useState("");
  const [error, setError] = useState("");
  const [undone, setUndone] = useState(false);
  const lock = useRef(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const ask = async (mode: "preview" | "apply" | "undo") => {
    if (lock.current) return;
    lock.current = true;
    setError("");
    setBusy({ preview: "Проверяю файлы…", apply: "Возвращаю файлы…", undo: "Отменяю возврат…" }[mode]);
    const url = `/api/runs/${id}/changes/`;
    try {
      if (mode === "undo") {
        await post(url + "undo", { id: data!.undo });
        setUndone(true);
      } else {
        const path = mode === "apply" ? "rewind" : "rewind-preview";
        setData(await post<Review>(url + path, { item, stamp: data?.stamp }));
      }
    } catch (e) {
      setError((e as Error).message);
      if (mode !== "undo") setData(undefined);
    } finally { lock.current = false; setBusy(""); }
  };
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    if (known) void ask("preview");
    else setError("Нет подтверждённой точки возврата. Можно проверить файлы по отдельности.");
    return () => el.close();
  }, []);
  const preview = !!data?.stamp;
  const count = data?.rows.filter(row => !row.skip).length ?? 0;
  return <dialog className="rewind-dialog" ref={dialog} aria-labelledby="rewind-title" onCancel={e => { e.preventDefault(); if (!busy) close(); }}>
    <header className="modal-head">
      <h2 id="rewind-title">{undone ? "Возврат отменён" : data && !preview ? "Итог возврата" : title}</h2>
      <button type="button" className="btn btn-ghost btn-icon" disabled={!!busy} aria-label="Закрыть" onClick={close}><X /></button>
    </header>
    {preview && <p>Разговор не изменится. Файлы вернутся к состоянию перед этой репликой.</p>}
    {preview && <p className="amber">Правки команд оболочки и субагентов не вернутся</p>}
    {data?.journalOnly && <p>Список взят из журнала Jarvis без запуска Claude. В нём могут отсутствовать файлы, которые видит только Claude.</p>}
    {preview && count < data!.rows.length && <p className="amber">{count ? `Вернутся только доступные файлы (${count} из ${data!.rows.length}).` : "Нет доступных файлов для возврата."}</p>}
    {data && !data.rows.length && <p>Нет файлов для возврата.</p>}
    {data && <ul>{data.rows.map(row => <li key={row.name}>
      <strong>{row.name}</strong>
      <span>{row.result ? undone && row.result === "made" ? "Возврат отменён" : outcome[row.result] : row.action}</span>
    </li>)}</ul>}
    {busy && <p role="status">{busy}</p>}
    {(error || data?.issue) && <p role="alert">{error || data?.issue}</p>}
    <footer>
      <a className="btn btn-ghost btn-sm" href={href.changes(id)} onClick={close}>Изменения</a>
      {error && known && <button className="btn btn-sm" disabled={!!busy} onClick={() => void ask("preview")}>Проверить заново</button>}
      {preview && count > 0 && <button className="btn btn-primary" disabled={!!busy} onClick={() => void ask("apply")}>{count < data!.rows.length ? `Вернуть доступные (${count})` : "Вернуть файлы"}</button>}
      {data?.undo && !undone && <button className="btn btn-primary" disabled={!!busy} onClick={() => void ask("undo")}>Отменить возврат</button>}
      {undone && <button className="btn" onClick={close}>Готово</button>}
    </footer>
  </dialog>;
}
