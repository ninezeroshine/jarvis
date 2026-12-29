// Разбор изменений исполнителя (#/r/<id>/changes): замечания к строкам, которые уходят одним сообщением, и возврат файла или
// фрагмента к прежнему виду. Что можно вернуть и почему нельзя, решает ядро (core/changes-desk.ts); страница показывает.
import { ChevronDown, ChevronRight, Loader2, MessageSquarePlus, Pencil, Send, Trash2, Undo2 } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import type { FileChange, HunkView, ReturnPreview } from "../../../core/changes-types.ts";
import { editRemarks, fetchPreview, giveBack, sendRemarks, undoReturn, useChanges, useRemarks, useUnsaved } from "../lib/changes.ts";
import { copyText } from "../ui/ContextMenu.tsx";
import { sendRun } from "../lib/control.ts";
import { openFile, useFileScope } from "../lib/files.ts";
import { hhmm, plural } from "../lib/format.ts";
import { atDesk } from "../lib/phone.ts";
import { newRemark, remarksMessage, placeOf, said, spotOf, type Remark } from "../lib/remark-text.ts";
import { href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { LoadError, Reveal } from "../ui/primitives.tsx";
import { ReviewLines } from "../ui/ReviewLines.tsx";

const KIND = { create: "новый", modify: "", delete: "удалён", rename: "переименован" } as const;
/** Больше строк — файл открывается свёрнутым: сначала видно, что вообще изменилось. */
const LONG = 400;
const remarksText = (n: number) => `${n} ${plural(n, ["замечание", "замечания", "замечаний"])}`;
const filesText = (n: number) => `${n} ${plural(n, ["файл", "файла", "файлов"])}`;

export function ChangesPage({ id }: { id: string }) {
  const run = useStore((s) => s.snap?.runs.find((r) => r.id === id) ?? null);
  // Чужой запуск, который занял или освободил папку, тоже меняет ответ «можно ли вернуть»
  const others = useStore((s) => s.snap?.runs.filter((r) => r.status === "working" || r.status === "waiting" || (r.long && r.long.phase !== "finished")).map((r) => r.id).join() ?? "");
  const { view, error, reload, put } = useChanges(id, `${run?.updatedAt}|${run?.status}|${run?.long?.phase}|${others}`);
  const remarks = useRemarks(id);
  const unsaved = useUnsaved(id);
  const [note, setNote] = useState<{ text: ReactNode } | null>(null);
  const [dropped, setDropped] = useState<Remark | null>(null);
  const [busy, setBusy] = useState(false);
  const status = useRef<HTMLParagraphElement>(null);

  const ready = remarks.filter(said);
  const message = ready.length ? remarksMessage(ready, view) : "";
  const finished = run?.long?.phase === "finished";
  const working = run?.status === "working" || run?.status === "waiting";
  const say = (text: ReactNode) => setNote({ text });
  // Кнопка, на которой стоял фокус, исчезла вместе с фрагментом: фокус — на ответ, а не в начало страницы
  useEffect(() => {
    if (note) status.current?.focus();
  }, [note]);

  const send = async () => {
    if (!message || busy) return;
    setBusy(true);
    if (finished) {
      const problem = await copyText(message);
      setBusy(false);
      say(problem ? "Не удалось скопировать замечания. " + problem : "Замечания скопированы для новой сессии.");
      return;
    }
    const got = await sendRemarks(id, view, (text) => sendRun(id, text)).finally(() => setBusy(false));
    if (!got) return; // причину говорит остров, замечания остаются
    setDropped(null);
    say(<>{got.sent ? `Отправлено: ${remarksText(got.sent)}.` : "Эти замечания уже отправлены из другой вкладки."} <a className="link" href={href.run(got.runId ?? id)}>Открыть ленту исполнителя</a></>);
  };
  const undo = async (ret: string) => {
    setBusy(true);
    try {
      const r = await undoReturn(id, ret);
      put(r.view);
      say(`Возврат отменён, правка снова на месте: ${r.label}.`);
    } catch (e) {
      say(`Возврат не отменён. ${(e as Error).message}`);
      void reload();
    } finally {
      setBusy(false);
    }
  };
  const drop = (r: Remark) => {
    editRemarks(id, (list) => list.filter((x) => x.id !== r.id));
    if (said(r)) setDropped(r);
  };

  const lost = remarks.filter((r) => !view?.files.some((f) => f.path === r.path));
  return (
    <div className="page changes-page">
      <Reveal className="page-head">
        <div style={{ minWidth: 0, flex: "1 1 300px" }}>
          <div className="crumbs">
            <a href={href.sessions()}>Сессии</a>
            <ChevronRight size={13} />
            <a href={href.run(id)}>{run?.title ?? "запуск"}</a>
          </div>
          <h1 className="page-title session-title">Изменения{view?.files.length ? ` · ${filesText(view.files.length)}` : ""}</h1>
        </div>
      </Reveal>

      <p ref={status} className="rv-status" role="status" tabIndex={-1}>
        {note?.text}
      </p>
      {view?.closed && !!view.files.length && <p className="rv-closed amber">Возврат закрыт. {view.closed}</p>}
      {error && view && <LoadError stale title="Изменения не обновились" error={error} onRetry={() => void reload()} />}

      {!!view?.returns.length && (
        <section className="card rv-returns" aria-label="Возвращено">
          <div className="card-title">Возвращено</div>
          <ul>
            {view.returns.map((r) => (
              <li key={r.id}>
                <span className="faint num">{hhmm(r.at)}</span>
                <span className="mono rv-ret-name">
                  {r.label}
                  {r.ended && <span className="amber"> · {r.ended === "half" ? "сделан наполовину" : "прервался, файл изменён позже"}</span>}
                </span>
                <button type="button" className="btn btn-ghost btn-sm" aria-disabled={busy || !!view.closed} onClick={() => !busy && !view.closed && void undo(r.id)}>
                  <Undo2 /> Отменить возврат
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}

      {!view ? (
        error ? (
          <section className="card">
            <LoadError title="Изменения не загрузились" error={error} onRetry={() => void reload()} />
          </section>
        ) : (
          <div className="card skel" style={{ height: 320 }} aria-label="Загружаю изменения" />
        )
      ) : view.files.length === 0 ? (
        <section className="card empty">
          <b>{view.returns.length ? "Все изменения возвращены" : "Изменённых файлов нет"}</b>
          {view.returns.length ? "Папка выглядит так, как до исполнителя." : working ? "Исполнитель ещё работает: правки появятся здесь сами." : "Исполнитель ничего не менял или всё вернул сам."}
        </section>
      ) : (
        <>
          <p className="faint rv-hint">
            Нажми на номер строки, чтобы оставить замечание{atDesk("; несколько строк — протяни или держи Shift. С клавиатуры: Tab до фрагмента, стрелки, Shift со стрелкой, Enter")}.
          </p>
          {view.files.map((f) => (
            <FileCard key={f.id} runId={id} file={f} closed={view.closed} remarks={remarks.filter((r) => r.path === f.path)} onDrop={drop} onReturned={(v, label) => (put(v), say(`Возвращено: ${label}. Отменить можно в списке «Возвращено».`))} />
          ))}
        </>
      )}
      {view?.notes.map((n) => (
        <p key={n} className="faint rv-hint">{n}</p>
      ))}
      {view && lost.length > 0 && (
        <section className="card" aria-label="Замечания к файлам, которых в списке уже нет">
          <div className="card-title">Файла в списке уже нет</div>
          {lost.map((r) => (
            <RemarkCard key={r.id} runId={id} r={r} moved onDrop={drop} />
          ))}
        </section>
      )}

      {(ready.length > 0 || dropped || (unsaved && remarks.length > 0)) && (
        <div className="rv-bar" role="region" aria-label="Неотправленные замечания">
          <span className="rv-bar-text">
            {unsaved && (
              <span className="rv-unsaved amber" role="alert">
                Браузер не сохранил замечания: его хранилище переполнено или выключено. Отправь их до того, как закрыть или обновить страницу.
              </span>
            )}
            {ready.length > 0 ? (
              <>
                <b>{remarksText(ready.length)}</b>
                <span className="faint">{message === null ? "Не помещаются в одно сообщение: сократи текст или отправь часть." : finished ? "Долгая работа завершена. Перенеси замечания в новую сессию." : working ? "Исполнитель получит всё одним сообщением в идущий ход." : "Исполнитель получит всё одним сообщением и продолжит работу."}</span>
              </>
            ) : (
              dropped && <span className="faint">Замечание удалено</span>
            )}
          </span>
          {dropped && (
            <button type="button" className="btn btn-ghost" onClick={() => (editRemarks(id, (list) => [...list, dropped]), setDropped(null))}>
              <Undo2 /> Вернуть удалённое
            </button>
          )}
          {ready.length > 0 && (
            <button type="button" className="btn btn-primary" disabled={busy || !message} onClick={() => void send()}>
              {busy ? <Loader2 className="spin" /> : !finished && <Send />} {finished ? "Скопировать замечания" : "Отправить исполнителю"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

interface CardProps {
  runId: string;
  file: FileChange;
  closed?: string;
  remarks: Remark[];
  onDrop: (r: Remark) => void;
  onReturned: (v: Awaited<ReturnType<typeof giveBack>>["view"], label: string) => void;
}

function FileCard({ runId, file: f, closed, remarks, onDrop, onReturned }: CardProps) {
  const scope = useFileScope();
  const total = f.hunks.reduce((n, h) => n + h.lines.length, 0);
  const [open, setOpen] = useState(total <= LONG || remarks.length > 0);
  // «»: файл целиком, id фрагмента — он один, null — ничего не возвращается
  const [asking, setAsking] = useState<string | null>(null);
  const placed = remarks.map((r) => ({ r, spot: spotOf(r, f) }));
  const loose = placed.filter((x) => !x.spot);
  const from = useRef<HTMLElement | null>(null);
  const ask = (what: string) => {
    from.current = document.activeElement as HTMLElement | null;
    setAsking(what);
  };
  const stop = () => {
    setAsking(null);
    from.current?.focus();
  };
  const panel = (hunk?: string) => <ReturnPanel runId={runId} file={f.id} hunk={hunk} onClose={stop} onDone={(v, label) => (setAsking(null), onReturned(v, label))} />;
  // Причина у всех фрагментов одна (прежнего вида нет) — говорится один раз, у имени файла
  const same = !!f.why && !f.hunks.some((h) => h.why) && f.kind !== "create" && f.kind !== "delete" && f.kind !== "rename";
  const single = f.kind === "create" || f.kind === "delete";
  return (
    <section className="card rv-file" aria-label={f.path}>
      <header className="rv-head">
        <button type="button" className="btn btn-ghost btn-icon btn-sm" aria-expanded={open} aria-label={`${open ? "Свернуть" : "Показать"} ${f.path}`} onClick={() => setOpen(!open)}>
          <ChevronDown className={open ? "is-flipped" : ""} />
        </button>
        <h2 className="rv-name mono">
          {f.kind === "delete" || f.hidden ? (
            f.path
          ) : (
            <button type="button" className="link" onClick={() => openFile(f.full, { scope })} title={f.full}>
              {f.path}
            </button>
          )}
          {f.from && <span className="faint"> ← {f.from}</span>}
        </h2>
        {KIND[f.kind] && <span className="chip">{KIND[f.kind]}</span>}
        {f.binary && <span className="chip">не текст</span>}
        {!f.hidden && (
          <span className="diff-count num" role="img" aria-label={`добавлено строк: ${f.add}, убрано: ${f.del}`}>
            {f.add > 0 && <span className="draft-plus">+{f.add}</span>}
            {f.del > 0 && <span className="draft-minus">−{f.del}</span>}
          </span>
        )}
        {!f.why && (
          <button type="button" className="btn btn-ghost btn-sm" aria-disabled={!!closed} data-tip-end data-tip={closed} onClick={() => !closed && ask("")}>
            <Undo2 /> Вернуть файл
          </button>
        )}
      </header>
      {f.why && <p className="rv-why faint">{f.hidden ? "" : "Вернуть нельзя. "}{f.why}</p>}
      {f.notes.map((n) => (
        <p key={n} className="rv-why faint">{n}</p>
      ))}
      {asking === "" && panel()}
      {loose.map(({ r }) => (
        <RemarkCard key={r.id} runId={runId} r={r} moved onDrop={onDrop} />
      ))}
      {open &&
        f.hunks.map((h) => (
          <div key={h.id} className="rv-hunk">
            {!single && !same && !f.binary && (
              <div className="rv-hunk-head">
                {h.why ? (
                  !f.why || f.hunks.some((x) => !x.why) || f.why !== h.why ? <span className="faint">Вернуть нельзя. {h.why}</span> : null
                ) : (
                  <button type="button" className="btn btn-ghost btn-sm" aria-disabled={!!closed} data-tip-end data-tip={closed} onClick={() => !closed && ask(h.id)}>
                    <Undo2 /> Вернуть фрагмент
                  </button>
                )}
              </div>
            )}
            {asking === h.id && panel(h.id)}
            <Fragment runId={runId} file={f} hunk={h} remarks={placed.filter((x) => x.spot?.hunk === h).map((x) => ({ r: x.r, at: x.spot!.to, ...placeOf(x.r, x.spot) }))} onDrop={onDrop} />
          </div>
        ))}
      {!open && f.hunks.length > 0 && (
        <button type="button" className="th-preview-more" onClick={() => setOpen(true)}>
          Показать {total} {plural(total, ["строку", "строки", "строк"])}
        </button>
      )}
      {f.step && (
        <p className="rv-why">
          <a className="link" href={href.run(runId, f.step)}>Показано начало правки, целиком она в ленте</a>
        </p>
      )}
      {f.binary && !f.why && <p className="rv-why faint">Строк для замечаний здесь нет: файл возвращается только целиком.</p>}
    </section>
  );
}

function Fragment({ runId, file, hunk, remarks, onDrop }: { runId: string; file: FileChange; hunk: HunkView; remarks: { r: Remark; at: number; where: string; gone: boolean }[]; onDrop: (r: Remark) => void }) {
  const box = useRef<HTMLDivElement>(null);
  return (
    <div ref={box}>
      <ReviewLines
        hunk={hunk}
        label={`Строки ${file.path}`}
        pick={(from, to) => editRemarks(runId, (list) => [...list, newRemark(crypto.randomUUID(), file, hunk, from, to)])}
        after={(i) =>
          remarks.filter((x) => x.at === i).map(({ r, where, gone }) => (
            <RemarkCard key={r.id} runId={runId} r={r} where={where} gone={gone} onDrop={onDrop} onClosed={() => box.current?.querySelector<HTMLElement>(`[data-line="${i}"]`)?.focus()} />
          ))
        }
      />
    </div>
  );
}

/** Замечание: готовое — текстом, открытое — полем. moved — его строк нет и в самой правке, поэтому код показан рядом; gone — их нет только в нынешнем файле. */
function RemarkCard({ runId, r, where = r.where, gone, moved, onDrop, onClosed }: { runId: string; r: Remark; where?: string; gone?: boolean; moved?: boolean; onDrop: (r: Remark) => void; onClosed?: () => void }) {
  const set = (patch: Partial<Remark>) => editRemarks(runId, (list) => list.map((x) => (x.id === r.id ? { ...x, ...patch } : x)));
  const editing = r.draft !== undefined;
  const save = () => {
    const text = r.draft?.trim() ?? "";
    if (text) set({ text, draft: undefined });
    else onDrop(r);
    onClosed?.();
  };
  const cancel = () => {
    if (r.text) set({ draft: undefined });
    else editRemarks(runId, (list) => list.filter((x) => x.id !== r.id));
    onClosed?.();
  };
  const several = r.code.includes("\n");
  return (
    <div className="rv-remark">
      <div className="rv-remark-head">
        <MessageSquarePlus size={13} />
        <span>
          Замечание{several && !gone && !moved ? `, ${where}` : ""}
          {(moved || gone) && <span className="faint"> · этих строк в файле уже нет, исполнитель увидит, как было ({where})</span>}
        </span>
      </div>
      {moved && <pre className="rv-remark-code mono">{r.code}</pre>}
      {editing ? (
        <>
          <textarea
            className="rv-text"
            aria-label={`Замечание к ${r.path}, ${where}`}
            placeholder="Что исправить в этих строках"
            rows={3}
            // Поле открыл сам человек; восстановленное после перезагрузки фокус не забирает
            autoFocus={!r.draft && !r.text}
            value={r.draft}
            onChange={(e) => set({ draft: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                e.preventDefault();
                save();
              } else if (e.key === "Escape" && (r.draft ?? "").trim() === r.text) {
                e.stopPropagation();
                cancel();
              }
            }}
          />
          <div className="rv-remark-acts">
            <button type="button" className="btn btn-sm" onClick={save} disabled={!r.draft?.trim()}>
              Готово
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={cancel}>
              Отмена
            </button>
            <span className="faint">{atDesk("Ctrl Enter. ")}Уйдёт, когда нажмёшь «Отправить исполнителю»</span>
          </div>
        </>
      ) : (
        <>
          <p className="rv-remark-text">{r.text}</p>
          <div className="rv-remark-acts">
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => set({ draft: r.text })}>
              <Pencil /> Изменить
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => (onDrop(r), onClosed?.())}>
              <Trash2 /> Удалить
            </button>
          </div>
        </>
      )}
    </div>
  );
}

/** Что изменится на диске, до самого возврата. Подтверждение действует на показанное: файл сменился — ядро откажет. */
function ReturnPanel({ runId, file, hunk, onClose, onDone }: { runId: string; file: string; hunk?: string; onClose: () => void; onDone: CardProps["onReturned"] }) {
  const [plan, setPlan] = useState<ReturnPreview | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => box.current?.focus({ preventScroll: true }), []);
  useEffect(() => {
    let live = true;
    setPlan(null);
    setError(null);
    fetchPreview(runId, file, hunk).then(
      (v) => live && setPlan(v),
      (e: Error) => live && setError(e.message),
    );
    return () => {
      live = false;
    };
  }, [runId, file, hunk, attempt]);
  const confirm = async () => {
    if (!plan || busy) return;
    setBusy(true);
    try {
      const r = await giveBack(runId, file, hunk, plan.stamp);
      onDone(r.view, r.label);
    } catch (e) {
      setPlan(null);
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <div
      ref={box}
      className="rv-return"
      role="group"
      aria-label={hunk ? "Возврат фрагмента" : "Возврат файла"}
      tabIndex={-1}
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        onClose();
      }}
    >
      {error ? (
        <p role="alert">Вернуть не вышло. {error}</p>
      ) : !plan ? (
        <p className="faint" role="status">
          <Loader2 size={13} className="spin" /> Сверяю с файлом на диске…
        </p>
      ) : (
        <>
          <p role="status">
            <b>Вот что изменится в файле.</b> {plan.what ?? (plan.hunks.length ? "Остальное останется как есть." : "Строки уже такие, как были до исполнителя.")}
          </p>
          {plan.hunks.map((h) => (
            <ReviewLines key={h.id} hunk={h} label="Что изменится при возврате" />
          ))}
        </>
      )}
      <div className="rv-remark-acts">
        {plan && (
          <button type="button" className="btn btn-sm" onClick={() => void confirm()} disabled={busy}>
            {busy ? <Loader2 className="spin" /> : <Undo2 />} Вернуть
          </button>
        )}
        {error && (
          <button type="button" className="btn btn-sm" onClick={() => setAttempt(attempt + 1)}>
            Посмотреть ещё раз
          </button>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} disabled={busy}>
          Не возвращать
        </button>
        {plan && <span className="faint">Возврат можно будет отменить</span>}
      </div>
    </div>
  );
}
