// Обновления программ: таблица версий и уведомление о новой. Jarvis ничего не ставит сам — только показывает команду.
import { ArrowUpRight, RefreshCw, X } from "lucide-react";
import type { UpdateItem } from "../../lib/types.ts";
import { checkUpdates, dismissUpdate, openNewSession } from "../../lib/control.ts";
import type { Comparison } from "../../../../core/capabilities.ts";
import { href } from "../../lib/router.ts";
import { changesTask, dayTime, updateState } from "../../lib/settings.ts";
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

const version = (c: Comparison) => `${c.title} ${c.from} → ${c.to}`;
const counts = (c: Comparison) => [
  c.ready.length && `уже работает · ${c.ready.length}`,
  c.todo.length && `нужна доработка · ${c.todo.length}`,
  c.removed.length && `исчезло · ${c.removed.length}`,
  c.paid?.length && `платно · ${c.paid.length}`,
].filter(Boolean).join("   /   ") || (c.note ? "частичная проверка" : "возможности не изменились");

function Lines({ lines }: { lines: string[] }) {
  const rows = lines.map((s, i) => <p className="set-about" key={i}>{s}</p>);
  return <>{rows.slice(0, 4)}{rows.length > 4 && <details><summary>Ещё {rows.length - 4}</summary>{rows.slice(4)}</details>}</>;
}

function Changes({ c, project }: { c: Comparison; project: string | null }) {
  const task = changesTask(c);
  return <div className="upd-changes">
    {c.note && <p className="amber">{c.note}</p>}
    {!!c.removed.length && <div><h4 className="set-name">Исчезло из списка</h4><Lines lines={c.removed} /></div>}
    {!!c.ready.length && <div><h4 className="set-name">Уже работает</h4><Lines lines={c.ready} /></div>}
    {!!c.paid?.length && <div><h4 className="set-name">Jarvis не включает: платно</h4><Lines lines={c.paid} /></div>}
    {task && <div>
      <div className="set-name">
        <h4>{c.todo.length ? "Нужна доработка Jarvis" : "Проверить последствия"}</h4>
        <button type="button" className="btn btn-ghost btn-sm" disabled={!project}
          onClick={() => project && openNewSession(project, task)}>Поручить</button>
      </div>
      <p className="set-about">{project ? "Откроется карточка в проекте Jarvis. Запускать её решаешь ты." : "Проекта Jarvis нет в списке. Проверь папки проектов."}</p>
      <Lines lines={c.todo} />
    </div>}
  </div>;
}

function Installed({ now }: { now: number }) {
  const v = useStore(s => s.snap?.updates?.capabilities);
  if (!v) return null;
  return <section className="set-calm upd-installed">
    <h3 className="set-name">Что изменилось после установки</h3>
    <p className="set-about">Codex сравниваю при проверке версий, Claude — при обновлении Jarvis, Gemini — при старте его сессии.</p>
    {!!v.waiting.length && <p role="status">Сравниваю возможности · {v.waiting.join(", ")}…</p>}
    {v.errors.map(s => <p key={s} className="amber" role="status">{s}</p>)}
    {!v.history.length && !v.waiting.length && <p className="set-about">Сравнений пока нет. Первый список сохраняю как основу для следующего обновления.</p>}
    {v.history.map((c, i) => <details className="upd-comparison" key={c.engine + c.at} open={i === 0 || c.fresh}>
      <summary>{version(c)} <span className="faint">{dayTime(c.at, now)}</span>
        {c.warning && <strong className="amber">{c.warning}</strong>}
        <span className="set-about">{counts(c)}</span>
      </summary>
      <Changes c={c} project={v.project} />
    </details>)}
  </section>;
}

export function UpdatesTable() {
  const v = useStore((s) => s.snap?.updates);
  const now = useNow(30e3);
  const { said, act, busy } = useRowAct();
  if (!v) return <p className="set-calm">Перезапусти ядро, чтобы увидеть версии программ.</p>;
  return (
    <>
      <Installed now={now} />
      <div className="roles-head">
        <h3 className="set-name">Версии программ</h3>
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
type Notice = UpdateItem | { id: UpdateItem["id"]; comparison: Comparison };
export function useFreshUpdate(): Notice | null {
  const v = useStore((s) => s.snap?.updates);
  const c = v?.capabilities?.history.find(x => x.fresh);
  const source = c && v?.items.find(i => i.engine === c.engine);
  if (source && c) return { id: source.id, comparison: c };
  return v?.items.find((i) => i.behind && i.latest && v.fresh.includes(i.id)) ?? null;
}

/** Строка острова: одна на версию, до закрытия. */
export function UpdateNotice({ i }: { i: Notice }) {
  const c = "comparison" in i ? i.comparison : null;
  const close = "comparison" in i ? "installed/" + i.comparison.to : i.latest!;
  return (
    <div className="island-row">
      <span className="dot dot-amber" />
      <a className="island-ann-title clip" href={href.settings("updates")}>
        {"comparison" in i ? version(i.comparison) : `Вышла новая версия: ${i.title} ${i.latest}`}
      </a>
      <span className="muted clip island-wide">{c ? c.warning || counts(c) : "обнови, команда в настройках"}</span>
      <button type="button" className="btn-icon island-act" onClick={() => void dismissUpdate(i.id, close)} aria-label={`Больше не напоминать о версии ${c?.to ?? close}`}>
        <X size={13} />
      </button>
    </div>
  );
}
