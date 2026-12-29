// Карточки решений в ленте: вопрос, разрешение, план.
import { Check, ClipboardList, Loader2, Play, ShieldQuestion, Wrench } from "lucide-react";
import { useState } from "react";
import type { RunItem } from "../../lib/types.ts";
import { askAnswer, unanswered } from "../../lib/ask.ts";
import { AWAY } from "../../lib/away.ts";
import { decide } from "../../lib/decisions.ts";
import { CardShell, Closed } from "../cards.tsx";
import { DiffCount, StepDiffView } from "../Diff.tsx";
import { Markdown } from "../Markdown.tsx";
import { TOOL_ICON, short } from "./tools.ts";

/**
 * Одно решение на карточку. Пока запрос в пути, кнопки неактивны, а на нажатой крутится индикатор: клик виден
 * сразу и второй раз не уйдёт. Запросы панели при отказе ядра возвращают null — тогда кнопки оживают,
 * а причину показывает уведомление. При успехе карточку закрывает событие ленты.
 */
export function useSend() {
  const [busy, setBusy] = useState<string | null>(null);
  const send = (key: string, request: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    void request().then((r) => r === null && setBusy(null));
  };
  return { busy, send };
}

export function AskCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "ask" }> }) {
  const [own, setOwn] = useState<Record<string, string>>({});
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const { busy, send: submit } = useSend();
  const open = it.state === "open";
  const send = (answers: Record<string, string>, key = "all") => submit(key, () => decide(runId, it.id, { kind: "ask", answers }));
  // Одиночный вопрос отвечается кликом по варианту; кнопка появляется, когда ответ вписан своим текстом
  const single = it.questions.length === 1 && !it.questions[0]!.multiSelect;
  const left = unanswered(it.questions, picked, own);
  const sendAll = () => send(Object.fromEntries(it.questions.map((q) => [q.question, askAnswer(q.options.map((o) => o.label), picked[q.question] ?? [], own[q.question] ?? "")])));

  return (
    <CardShell tone="amber" state={it.state} icon={<ShieldQuestion size={15} />} title={it.questions.length > 1 ? "Несколько вопросов" : (it.questions[0]?.header || "Вопрос")} meta={open ? "ждёт ответа" : undefined}>
      {it.questions.map((q) => {
        const ans = it.answers?.[q.question];
        return (
          <div key={q.question} className="ask-q">
            <p className="ask-text">{q.question}</p>
            {open ? (
              <>
                <div className="ask-options">
                  {q.options.map((o, i) => {
                    const rec = /рекоменд/i.test(o.label + o.description) || (i === 0 && q.options.length > 1 && /\(рекомендую\)/i.test(o.description));
                    const sel = picked[q.question]?.includes(o.label);
                    return (
                      <button
                        key={o.label}
                        className={`ask-opt ${sel || busy === o.label ? "is-picked" : ""}`}
                        disabled={!!busy}
                        onClick={() => {
                          if (single) return send({ [q.question]: askAnswer(q.options.map((x) => x.label), [o.label], own[q.question] ?? "") }, o.label);
                          setPicked((p) => {
                            const cur = p[q.question] ?? [];
                            // Повторный клик снимает отметку в любом вопросе: в ответ уходит всё выделенное вместе со своим текстом,
                            // и заменить вариант текстом можно только сняв его.
                            const next = cur.includes(o.label) ? cur.filter((x) => x !== o.label) : q.multiSelect ? [...cur, o.label] : [o.label];
                            return { ...p, [q.question]: next };
                          });
                        }}
                      >
                        <span className="ask-opt-label">
                          {busy === o.label && <Loader2 size={13} className="spin" />}
                          {o.label.replace(/\s*\(рекомендую\)/i, "")}
                          {rec && <span className="chip chip-lime">рекомендую</span>}
                        </span>
                        {o.description && <span className="ask-opt-desc">{o.description.replace(/\s*\(рекомендую\)/i, "")}</span>}
                      </button>
                    );
                  })}
                </div>
                <input
                  className="ask-own"
                  placeholder="Свой ответ…"
                  disabled={!!busy}
                  value={own[q.question] ?? ""}
                  onChange={(e) => setOwn((s) => ({ ...s, [q.question]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && single && !left.length) sendAll();
                  }}
                />
              </>
            ) : (
              <Closed text={ans ? `Ответ: ${ans}` : it.state === "expired" ? "Вопрос закрыт без ответа" : "Отвечено"} tone={ans ? "lime" : "plain"} />
            )}
          </div>
        );
      })}
      {open && (!single || !left.length) && (
        <div className="dcard-actions">
          <button className="btn btn-primary" disabled={!!busy || left.length > 0} onClick={sendAll}>
            {busy === "all" && <Loader2 className="spin" />} Ответить
          </button>
          {left.length > 0 && (
            <span className="faint ask-left" role="status">
              {left.length === it.questions.length ? "Отметь вариант или впиши свой ответ" : `Ещё без ответа: ${left.map((q) => q.header || q.question).join(", ")}`}
            </span>
          )}
        </div>
      )}
    </CardShell>
  );
}

export function PermissionCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "permission" }> }) {
  // Ядро издалека такое разрешение не примет: кнопка была бы обманом
  const locked = AWAY && it.away === "home";
  const { busy, send } = useSend();
  const answer = (key: string, d: Record<string, unknown>) => send(key, () => decide(runId, it.id, { kind: "permission", ...d }));
  const open = it.state === "open";
  const Icon = TOOL_ICON[short(it.tool)] ?? Wrench;
  const isEdit = ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(it.tool);
  // Кнопку рисует признак от ядра; само право ядро проверяет по своей записи об этой карточке.
  const grant = it.runGrant?.join(", ");
  // runGrantWhat — категория рутины (серверы, чтение вне проекта); иначе runGrantRule есть только у загрузки файлов на сайт;
  // без обоих разрешение — на программу деплоя
  const routine = it.runGrantWhat;
  const upload = !routine && !!it.runGrantRule;
  if (!open)
    return <Closed text={`${it.title} — ${it.state === "allowed" ? "разрешено" : it.state === "denied" ? "отклонено" : "запрос закрыт"}`} tone={it.state === "allowed" ? "lime" : it.state === "denied" ? "coral" : "plain"} />;
  return (
    <CardShell tone="amber" state={it.state} icon={<Icon size={15} />} title={it.title} meta="нужно разрешение">
      {it.diff?.text ? (
        <div className="dcard-diff">
          <span className="dcard-file">
            {!it.detail.startsWith("{") && <span className="mono clip">{it.detail.split("\n")[0]}</span>} <DiffCount diff={it.diff} />
          </span>
          <StepDiffView diff={it.diff} />
        </div>
      ) : (
        <pre className="dcard-detail mono">{it.detail}</pre>
      )}
      {it.hint && <p className="dcard-why">{it.hint}</p>}
      {locked && <p className="dcard-why amber">Разрешить это можно только с домашнего компьютера: действие дошло бы до ключей или внутренних данных Jarvis. Отсюда можно отклонить, а без ответа агент подождёт.</p>}
      {AWAY && it.away === "proof" && <p className="dcard-why">Действие меняет настройки программ или код самого Jarvis, даёт агентам больше самостоятельности или открывает им новый сайт, поэтому «Разрешить» здесь попросит отпечаток или Face ID.</p>}
      <div className="dcard-actions">
        {!locked && (
          <button className="btn btn-primary" disabled={!!busy} onClick={() => answer("allow", { allow: true })}>
            {busy === "allow" ? <Loader2 className="spin" /> : <Check />} Разрешить
          </button>
        )}
        {grant && !locked && (
          <button
            className="btn"
            disabled={!!busy}
            onClick={() => answer("run", { allow: true, forRun: true })}
            data-tip={
              routine
                ? `Такие действия пойдут без карточки, пока агент не закончит ход. Рядом с push, деплоем, удалением чужого или обращением к ядру карточка останется. Навсегда это включается в настройках. Действия видны на странице запуска, там же отзыв.`
                : upload
                  ? `Файлы из папки проекта и временной папки пойдут на ${grant} без карточки, пока агент не закончит ход. Файл из другого места придёт карточкой. Отправки видны на странице запуска, там же отзыв.`
                  : `Деплой через ${grant} пойдёт без карточки, пока агент не закончит ход. Команды видны на странице запуска, там же отзыв.`
            }
          >
            {busy === "run" && <Loader2 className="spin" />} {routine ? `Разрешить ${routine} до конца этого запуска` : upload ? `Разрешить загрузки на ${grant} до конца этого запуска` : `Разрешить ${grant} до конца этого запуска`}
          </button>
        )}
        {isEdit && !locked && (
          <button className="btn" disabled={!!busy} onClick={() => answer("always", { allow: true, always: true })}>
            {busy === "always" && <Loader2 className="spin" />} Разрешать правки до конца
          </button>
        )}
        <button className={locked ? "btn" : "btn btn-ghost"} disabled={!!busy} onClick={() => answer("deny", { allow: false })}>
          {busy === "deny" && <Loader2 className="spin" />} Отклонить
        </button>
      </div>
    </CardShell>
  );
}

export function PlanCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "plan" }> }) {
  const [fb, setFb] = useState("");
  const [revising, setRevising] = useState(false);
  const { busy, send } = useSend();
  const answer = (key: string, d: Record<string, unknown>) => send(key, () => decide(runId, it.id, { kind: "plan", ...d }));
  const open = it.state === "open";
  return (
    <CardShell tone={open ? "amber" : "plain"} state={it.state} icon={<ClipboardList size={15} />} title="План готов" meta={open ? "утверди или попроси доработать" : undefined}>
      <div className="dcard-plan">
        <Markdown source={it.plan} />
      </div>
      {open ? (
        revising ? (
          <div className="dcard-revise">
            <textarea autoFocus value={fb} disabled={!!busy} onChange={(e) => setFb(e.target.value)} placeholder="Что поправить в плане?" rows={3} />
            <div className="dcard-actions">
              <button className="btn btn-primary" disabled={!fb.trim() || !!busy} onClick={() => answer("revise", { approve: false, feedback: fb.trim() })}>
                {busy === "revise" && <Loader2 className="spin" />} Отправить замечания
              </button>
              <button className="btn btn-ghost" disabled={!!busy} onClick={() => setRevising(false)}>
                Отмена
              </button>
            </div>
          </div>
        ) : (
          <div className="dcard-actions">
            <button className="btn btn-primary" disabled={!!busy} onClick={() => answer("edits", { approve: true, mode: "acceptEdits" })}>
              {busy === "edits" ? <Loader2 className="spin" /> : <Play />} Утвердить, правки сами
            </button>
            <button className="btn" disabled={!!busy} onClick={() => answer("confirm", { approve: true, mode: "default" })}>
              {busy === "confirm" && <Loader2 className="spin" />} Утвердить, с подтверждением
            </button>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => setRevising(true)}>
              Доработать
            </button>
          </div>
        )
      ) : (
        <Closed
          text={
            it.state === "approved" && it.held
              ? "План утверждён — правки начнутся, когда в папке проекта закончит исполнитель другого ведущего"
              : it.state === "approved"
                ? "План утверждён — агент работает"
                : it.state === "revise"
                  ? `Отправлено на доработку: ${it.feedback ?? ""}`
                  : "План закрыт"
          }
          tone={it.state === "approved" && !it.held ? "lime" : "plain"}
        />
      )}
    </CardShell>
  );
}
