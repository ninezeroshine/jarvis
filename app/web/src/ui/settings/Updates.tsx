// Обновления программ: таблица версий и уведомление о новой. Jarvis ничего не ставит сам — только показывает команду.
import { ArrowUpRight, RefreshCw, X } from "lucide-react";
import type { UpdateItem } from "../../lib/types.ts";
import { checkUpdates, dismissUpdate } from "../../lib/control.ts";
import { href } from "../../lib/router.ts";
import { dayTime, updateState } from "../../lib/settings.ts";
import { useStore } from "../../lib/store.ts";
import { useNow } from "../primitives.tsx";
import { Command } from "./Copy.tsx";
import { RowStatus, useRowAct } from "./save.tsx";

function UpdateRow({ i }: { i: UpdateItem }) {
  const st = updateState(i);
  return (
    <li className="upd-row">
      <div className="set-text">
        <div className="set-name">
          {i.title} <span className={`chip ${st.tone === "amber" ? "chip-amber" : ""}`}>{st.text}</span>
        </div>
        <p className="set-about">
          стоит {i.installed ?? "—"}
          {i.latest && ` · последняя ${i.latest}`}
          {i.tested && ` · проверена с Jarvis на ${i.tested}`}
        </p>
        {i.note && <p className="set-about">{i.note}</p>}
        {i.behind && i.major && <p className="amber">Большое обновление: прочитай список изменений до установки.</p>}
      </div>
      <div className="set-controls">
        {i.behind && <Command text={i.command} what={`Обновить ${i.title}`} />}
        {i.notesUrl && (
          <a className="btn btn-ghost btn-sm" href={i.notesUrl} target="_blank" rel="noopener noreferrer" aria-label={`Что нового: ${i.title}`}>
            Что нового <ArrowUpRight size={12} />
          </a>
        )}
      </div>
    </li>
  );
}

export function UpdatesTable() {
  const v = useStore((s) => s.snap?.updates);
  const now = useNow(30e3);
  const { said, act, busy } = useRowAct();
  if (!v) return <p className="set-calm">Перезапусти ядро, чтобы увидеть версии программ.</p>;
  return (
    <>
      <div className="roles-head">
        <span className="faint">{v.checkedAt ? `Проверено ${dayTime(v.checkedAt, now)}` : "Ещё не проверялось"}</span>
        <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void act(checkUpdates, { wait: "Проверяю версии…", ok: "Проверено", fail: "Не проверилось" })}>
          <RefreshCw size={12} className={busy ? "spin" : ""} /> Проверить сейчас
        </button>
        <RowStatus said={said} />
      </div>
      {v.error && <p className="set-calm">Последняя проверка не удалась: {v.error}. Показано то, что известно.</p>}
      {v.items.length ? (
        <ul className="upd-list">
          {v.items.map((i) => (
            <UpdateRow key={i.id} i={i} />
          ))}
        </ul>
      ) : (
        <p className="set-calm">Версий пока нет. Нажми «Проверить сейчас».</p>
      )}
    </>
  );
}

/** О какой новой версии сказать сейчас: первая из тех, что ядро ещё не показывало. */
export function useFreshUpdate(): UpdateItem | null {
  const v = useStore((s) => s.snap?.updates);
  return v?.items.find((i) => i.behind && i.latest && v.fresh.includes(i.id)) ?? null;
}

/** Строка острова: одна на версию, до закрытия. */
export function UpdateNotice({ i }: { i: UpdateItem }) {
  return (
    <div className="island-row">
      <span className="dot dot-amber" />
      <a className="island-ann-title clip" href={href.settings("updates")}>
        Вышла новая версия: {i.title} {i.latest}
      </a>
      <span className="muted clip island-wide">обнови, команда в настройках</span>
      <button type="button" className="btn-icon island-act" onClick={() => void dismissUpdate(i.id, i.latest!)} aria-label={`Больше не напоминать о версии ${i.latest}`}>
        <X size={13} />
      </button>
    </div>
  );
}
