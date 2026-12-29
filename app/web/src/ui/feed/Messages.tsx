// Реплики ленты: ответ агента и сообщение владельца с вложениями.
import { Check, Copy, Undo2 } from "lucide-react";
import { useContext, useState } from "react";
import type { FileRef, RunItem } from "../../lib/types.ts";
import { fileState, kindText, rawUrl, sizeText } from "../../lib/attachments.ts";
import { Feed, attachmentCover, attachmentThumb, isShot, type Source } from "../../lib/files.ts";
import { hhmm } from "../../lib/format.ts";
import { AttachmentChip } from "../AttachmentChip.tsx";
import { MenuButton, menuProps } from "../ContextMenu.tsx";
import { Markdown } from "../Markdown.tsx";
import { useStore } from "../../lib/store.ts";
import { setUi } from "../../lib/control.ts";
import { Rewind } from "../Rewind.tsx";

/** final — ответ, которым кончился ход: копирование и «⋯» стоят под ним, у остальных — под курсором. */
export function TextReply({ runId, it, final }: { runId: string; it: Extract<RunItem, { k: "text" }>; final: boolean }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!it.text) return;
    void navigator.clipboard?.writeText(it.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };
  // Пока ответ идёт потоком, меню нет: текст ещё не целиком
  const done = !it.streaming && !!it.text.trim();
  const sessionId = useStore(s => it.uuid && s.snap?.runs.find(r => r.id === runId && r.can?.includes("branch"))?.sessionId);
  const branch = sessionId && it.uuid ? () => setUi({ resume: { sessionId, at: it.uuid, t: it.t } }) : undefined;
  const subject = { k: "text" as const, id: it.id, runId, text: it.text, branch };
  return (
    <div className={`th-text-wrap ${it.streaming ? "is-streaming" : ""}`} data-sel={done ? "msg" : undefined} {...(done ? menuProps("message", subject) : {})}>
      <div className={`th-text ${it.streaming ? "is-streaming" : ""}`}>
        {it.text ? <Markdown source={it.text} shots /> : <span className="th-caret" />}
      </div>
      {done && (
        <span className={`th-text-tools ${final ? "is-final" : ""}`}>
          {it.text.length > 20 && (
            <button type="button" className={`th-copy ${copied ? "is-copied" : ""}`} onClick={copy} aria-label="Скопировать ответ" data-tip={copied ? "Скопировано" : "Скопировать"}>
              {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
          )}
          <MenuButton kind="message" subject={subject} label="ответ" />
        </span>
      )}
    </div>
  );
}

/** Вложение в ленте: изображение — миниатюрой, остальное — чипом; клик открывает просмотрщик. Файл, удалённый по сроку, тускнеет; ядро не ответило — «Повторить». */
function SentFile({ f, among, item }: { f: FileRef; among: readonly FileRef[]; item: string }) {
  const feed = useContext(Feed);
  const [state, setState] = useState<"ok" | "gone" | "error">("ok");
  const [attempt, setAttempt] = useState(0);
  const sub = `${sizeText(f.size)} · ${kindText(f)}`;
  // Снимок листается по всему разговору, документ — по документам этого сообщения
  const open = () => feed.open({ from: "attachment", file: f }, { item, among: among.map((file): Source => ({ from: "attachment", file })).filter((s) => !isShot(s)) });
  const retry = () => {
    setState("ok");
    setAttempt(attempt + 1);
  };
  if (state === "error") return <AttachmentChip name={f.name} kind={f.kind} sub={sub} state="error" error="не загрузился: ядро не ответило" onRetry={retry} />;
  if (state === "gone") return <AttachmentChip name={f.name} kind={f.kind} sub="удалён по сроку" dim />;
  if (f.kind === "image")
    return (
      <li>
        <button type="button" className="att-shot" onClick={open} aria-label={`Открыть ${f.name}`} data-tip={`${f.name} · ${sub}`}>
          <img
            // Лёгкая копия; не вышла — со второй попытки сама картинка
            src={attempt ? `${rawUrl(f.id)}?r=${attempt}` : attachmentCover(f.id)}
            alt={f.name}
            loading="lazy"
            onError={() => void fileState(f.id).then((s) => (s === "ok" && !attempt ? setAttempt(1) : setState(s === "gone" ? "gone" : "error")))}
          />
        </button>
      </li>
    );
  return <AttachmentChip name={f.name} kind={f.kind} sub={sub} {...attachmentThumb(f)} onOpen={open} />;
}

/** Реплика владельца: текст, вложения, копирование и «вернуть в поле» у последней реплики (вместо правки сообщения с веткой). */
export function UserMessage({ runId, it, onReuse }: { runId: string; it: Extract<RunItem, { k: "user" }>; onReuse?: (text: string) => void }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    void navigator.clipboard?.writeText(it.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  const [open, setOpen] = useState(false);
  const scope = useStore(s => {
    const run = s.snap?.runs.find(r => r.id === runId);
    return run?.kind !== "worker" ? null : run.can?.includes("rewindFiles") ? "point" : "changes";
  });
  const subject = { k: "user" as const, id: it.id, rewind: scope === "point" ? () => setOpen(true) : undefined, runId, text: it.text, reuse: onReuse ? () => onReuse(it.text) : undefined };
  return (
    <div className="th-user" data-sel={it.text ? "msg" : undefined} {...(it.text ? menuProps("message", subject) : {})}>
      {it.files && it.files.length > 0 && (
        <ul className="att-list th-files" aria-label="Вложения сообщения">
          {it.files.map((f) => (
            <SentFile key={f.id} f={f} among={it.files!} item={it.id} />
          ))}
        </ul>
      )}
      {it.text && <div className="th-user-text">{it.text}</div>}
      <span className="th-user-tools">
        {scope && <Rewind runId={runId} item={it.id} uuid={it.uuid} open={open} setOpen={setOpen} supported={scope === "point"} />}
        {it.text && onReuse && (
          <button type="button" className="th-user-btn" onClick={() => onReuse(it.text)} aria-label="Вернуть сообщение в поле ввода" data-tip-end data-tip="Вернуть в поле ввода">
            <Undo2 size={12} />
          </button>
        )}
        {it.text && (
          <button type="button" className={`th-user-btn ${copied ? "is-copied" : ""}`} onClick={copy} aria-label="Скопировать сообщение" data-tip-end data-tip={copied ? "Скопировано" : "Скопировать"}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        )}
        {it.text && <MenuButton kind="message" subject={subject} label="сообщение" className="th-user-btn" />}
        {it.ultra && (
          <span className="th-miss lime" data-tip-end data-tip="В реплике есть слово ultracode: на этот ход агент может раздать работу помощникам — до 4 разом. Быстро тратит лимит">
            Ultra Code · этот ход
          </span>
        )}
        {it.miss && (
          <span className={`th-miss ${it.miss === "lost" ? "amber" : "faint"}`} data-tip-end data-tip={it.miss === "returned" ? "Программа отказалась начать ход. Повторно текст не отправлялся" : it.miss === "lost" ? "Ход оборвался раньше, чем стало ясно, прочитала ли модель это сообщение. Ядро само его не отправит: оно уйдёт вместе со следующим твоим сообщением" : "Модель прочитает сообщение между действиями или следующим ходом"}>
            {it.miss === "returned" ? "не отправлено" : it.miss === "lost" ? "могло не дойти" : "ещё не прочитано"}
          </span>
        )}
        <span className="th-time">{hhmm(it.t)}</span>
      </span>
    </div>
  );
}
