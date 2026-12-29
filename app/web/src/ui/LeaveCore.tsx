// Перезапуск и выключение ядра останавливают команды проектов: перед этим они названы, и владелец подтверждает.
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import type { ActionRun } from "../lib/types.ts";

export function LeaveCore({ what, go, note, runs, workers, onGo, onStay }: { what: string; go: string; note?: string; runs: ActionRun[]; workers: number; onGo: () => void; onStay: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => dialog.current?.showModal(), []);
  return createPortal(
    <dialog ref={dialog} className="modal pc-leave" aria-labelledby="leave-title" onCancel={(e) => (e.preventDefault(), onStay())}>
      <header className="modal-head">
        <div>
          <h2 id="leave-title">{what}</h2>
          {note && <p>{note}</p>}
          {(!note || runs.length > 0) && <p className="faint">{!runs.length ? "Команды проектов уже завершились." : runs.length === 1 ? "Работает команда проекта, она остановится:" : "Работают команды проектов, они остановятся:"}</p>}
        </div>
      </header>
      <ul className="pc-leave-list">
        {runs.map((r) => (
          <li key={`${r.project}:${r.command}`}>
            <span className={`dot ${r.state === "left" ? "dot-amber" : "dot-lime is-live"}`} /> {r.title} · {r.projectName}
          </li>
        ))}
      </ul>
      {runs.length > 0 && <p className="faint">После запуска ядра команды нужно запустить вручную.</p>}
      {workers > 0 && <p>Ядро также прервёт работу исполнителей ({workers}).</p>}
      <footer className="modal-foot">
        <button className="btn" onClick={onStay} autoFocus>Не сейчас</button>
        <button className="btn btn-primary" onClick={onGo}>{go}</button>
      </footer>
    </dialog>,
    document.body,
  );
}
