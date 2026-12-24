// Лист опроса в ленте: у Джарвиса — в разговоре, у исполнителя — на странице его запуска. Все вопросы сразу, отвечаются
// в любом порядке. Черновик ответов живёт в localStorage и переживает перезагрузку вкладки и перезапуск ядра; стирается,
// когда лист отвечен или закрыт. Отправка — сообщением владельца тому, кто спросил (ядро собирает текст само). Отказ ядра —
// уведомлением, лист и черновик на месте.
import { Check, ChevronDown, ListChecks, Loader2, Send, Sparkles, X } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import type { RunItem, SurveyQuestion } from "../lib/types.ts";
import { answerSurvey, closeSurvey } from "../lib/control.ts";
import { SURVEY_EXTRA, acceptRecommended, answeredCount, canSend, draftEmpty, draftKey, readDraft, recommendable, replyBody, type SurveyDraft } from "../lib/survey.ts";
import { CardShell, Closed } from "./cards.tsx";
import { QuestionBlock } from "./QuestionBlock.tsx";
import { VoiceField } from "./VoiceField.tsx";
import { ease } from "./primitives.tsx";
import { useStore } from "../lib/store.ts";
import { SENIOR, leadName, leadOf } from "../lib/derive.ts";

type SurveyItem = Extract<RunItem, { k: "survey" }>;
/** Кто решит пропущенное и «Реши сам»: ведущий (Джарвис или помощник — его имя) на своём листе, исполнитель — «агент». */
export type Asker = string;

export function SurveySheet({ it, runId }: { it: SurveyItem; runId: string }) {
  const asker: Asker = useStore((s) => {
    const r = s.snap?.runs.find((x) => x.id === runId);
    return r?.kind === "worker" ? "агент" : leadName(r ? leadOf(r) : SENIOR, s.snap?.leads ?? []);
  });
  // Лист отвечен или закрыт — в этой вкладке или в другой: черновик больше не нужен
  useEffect(() => {
    if (it.state !== "open") clearDraft(it.id);
  }, [it.state, it.id]);
  if (it.state === "answered") return <Answered it={it} asker={asker} />;
  if (it.state === "closed") return <Closed text={`Опрос «${it.title}» закрыт без ответов${it.closedWhy ? ` · ${it.closedWhy}` : ""}`} />;
  return <OpenSheet it={it} asker={asker} />;
}

/** «Джарвис решит сам и пометит» / «агент решит сам и назовёт в отчёте». */
const decides = (asker: Asker) => (asker !== "агент" ? `${asker} решит сам и пометит` : "агент решит сам и назовёт в отчёте");

function clearDraft(id: string) {
  try {
    localStorage.removeItem(draftKey(id));
  } catch {
    // хранилище браузера недоступно — стирать нечего
  }
}

function loadDraft(it: SurveyItem): SurveyDraft {
  try {
    return readDraft(localStorage.getItem(draftKey(it.id)), it.questions);
  } catch {
    return readDraft(null, it.questions);
  }
}

function OpenSheet({ it, asker }: { it: SurveyItem; asker: Asker }) {
  const [draft, setDraft] = useState(() => loadDraft(it));
  const [busy, setBusy] = useState<"send" | "finish" | "close" | null>(null);
  const [confirmClose, setConfirmClose] = useState(false);
  const box = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();
  const total = it.questions.length;
  const done = answeredCount(it.questions, draft);
  const recs = recommendable(it.questions, draft);
  const ready = canSend(it.questions, draft);

  // Черновик — с задержкой 300 мс: набор текста не пишет в хранилище на каждую букву
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        if (draftEmpty(draft)) localStorage.removeItem(draftKey(it.id));
        else localStorage.setItem(draftKey(it.id), JSON.stringify(draft));
      } catch {
        // хранилище браузера переполнено или закрыто: черновик живёт до перезагрузки
      }
    }, 300);
    return () => clearTimeout(t);
  }, [draft, it.id]);

  // Свежий лист встаёт началом к верху ленты, а не прыгает в конец: читать его сверху. Старый (перезагрузка) — не трогаем.
  useEffect(() => {
    if (Date.now() - it.t > 30_000) return;
    const id = requestAnimationFrame(() => box.current?.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" }));
    return () => cancelAnimationFrame(id);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const change = (next: (d: SurveyDraft) => SurveyDraft) => setDraft((d) => next(d));
  const send = async (finish: boolean) => {
    if (busy || (!finish && !ready)) return;
    setBusy(finish ? "finish" : "send");
    const r = await answerSurvey(it.id, replyBody(it.questions, draft, finish));
    // при успехе лист закроет событие ленты; при отказе кнопки оживают, причину показало уведомление
    if (r === null) setBusy(null);
    else clearDraft(it.id);
  };
  const close = async () => {
    if (busy) return;
    setBusy("close");
    const r = await closeSurvey(it.id);
    if (r === null) setBusy(null);
    else clearDraft(it.id);
  };
  const submitKey = () => void send(false);

  return (
    <div ref={box} className="survey" data-survey={it.id} onKeyDown={(e) => e.key === "Escape" && confirmClose && setConfirmClose(false)}>
      <CardShell
        tone="amber"
        state="open"
        icon={<ListChecks size={15} />}
        title={it.title}
        meta={
          <>
            {(it.wave ?? 1) > 1 && (
              <span className="faint" data-tip-below data-tip-end data-tip={`Уточнение после твоих ответов. Третьего листа по этой задаче не будет: неясное ${decides(asker)}`}>
                уточнение · лист {it.wave} из 2
              </span>
            )}
            <span className="amber">ждёт твоих ответов</span>
          </>
        }
      >
        {(it.intro || it.project) && (
          <p className="dcard-why">
            {it.project && <span className="chip">{it.project}</span>} {it.intro}
          </p>
        )}
        <p className="faint sq-lead">Отвечай в любом порядке: кликом, своими словами или голосом. Можно ответить не на все — пропущенное {decides(asker)}.</p>
        <ol className="sq-list">
          {it.questions.map((q, i) => (
            <li key={q.id}>
              <QuestionBlock n={i + 1} q={q} draft={draft} onChange={change} disabled={!!busy} onSubmitKey={submitKey} asker={asker} />
            </li>
          ))}
        </ol>
        <div className="sq-extra">
          <span className="sq-extra-label">Добавить своими словами</span>
          <VoiceField
            value={draft.extra}
            onChange={(t) => change((d) => ({ ...d, extra: t }))}
            max={SURVEY_EXTRA}
            placeholder="Что ещё важно знать до начала работы…"
            label="Дополнение к ответам"
            disabled={!!busy}
            onSubmitKey={submitKey}
          />
        </div>
        <div className="sq-foot" role="group" aria-label="Ответы на опрос">
          <span className="sq-count" aria-live="polite">
            отвечено <b className="num">{done}</b> из <span className="num">{total}</span>
          </span>
          <div className="sq-actions">
            <AnimatePresence initial={false} mode="popLayout">
              {confirmClose ? (
                <motion.div key="confirm" className="sq-confirm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.22, ease }}>
                  <span className="coral">Закрыть опрос? Ответы не уйдут.</span>
                  <button type="button" className="btn btn-danger" disabled={!!busy} onClick={() => void close()} autoFocus>
                    {busy === "close" ? <Loader2 className="spin" /> : <X />} Закрыть
                  </button>
                  <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => setConfirmClose(false)}>
                    Не закрывать
                  </button>
                </motion.div>
              ) : (
                <motion.div key="main" className="sq-confirm" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.22, ease }}>
                  <button type="button" className="btn btn-primary" disabled={!ready || !!busy} onClick={() => void send(false)} data-tip={ready ? "Ctrl+Enter" : "Ответь хотя бы на один вопрос или добавь своими словами"}>
                    {busy === "send" ? <Loader2 className="spin" /> : <Send />} Отправить ответы
                  </button>
                  {recs > 0 && (
                    <button type="button" className="btn" disabled={!!busy} onClick={() => change((d) => acceptRecommended(it.questions, d))} data-tip="Поставит рекомендованные варианты там, где ответа ещё нет. Отправишь сам">
                      <Sparkles /> Принять рекомендованное · {recs}
                    </button>
                  )}
                  <button type="button" className="btn" disabled={!!busy} onClick={() => void send(true)} data-tip={`Отправит отвеченное, остальное ${asker} решит сам и больше не спросит`}>
                    {busy === "finish" && <Loader2 className="spin" />} Остальное реши сам
                  </button>
                  <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => setConfirmClose(true)}>
                    Закрыть опрос
                  </button>
                </motion.div>
              )}
            </AnimatePresence>
          </div>
        </div>
      </CardShell>
    </div>
  );
}

/** Строка одного ответа для свёрнутого листа. */
function answerLine(q: SurveyQuestion, it: SurveyItem, asker: Asker): string {
  const a = it.answers?.find((x) => x.q === q.id);
  if (!a) return `не ответил — решит ${asker}`;
  if (a.delegated) return "Реши сам";
  const labels = a.picked.map((p) => q.options.find((o) => o.id === p)?.label).filter(Boolean);
  return [labels.join("; "), a.own ? `«${a.own}»` : ""].filter(Boolean).join(" · ");
}

/** Отвеченный лист: строка «Опрос «…» · отвечено N из M», раскрывается списком «вопрос → ответ» только для чтения. */
function Answered({ it, asker }: { it: SurveyItem; asker: Asker }) {
  const [open, setOpen] = useState(false);
  const n = it.questions.filter((q) => it.answers?.some((a) => a.q === q.id)).length;
  return (
    <div className="sq-done">
      <button type="button" className="dcard-closed tone-lime sq-done-btn" onClick={() => setOpen(!open)} aria-expanded={open}>
        <Check size={13} /> {(it.wave ?? 1) > 1 ? "Уточнение" : "Опрос"} «{it.title}» · отвечено {n} из {it.questions.length}
        {it.finish ? ` · остальное решит ${asker}` : ""}
        <ChevronDown size={13} className={`sq-chev ${open ? "is-open" : ""}`} />
      </button>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div className="sq-done-body" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }}>
            <ol className="sq-done-list">
              {it.questions.map((q) => (
                <li key={q.id}>
                  <span className="sq-done-q">{q.text}</span>
                  <span className={it.answers?.some((a) => a.q === q.id) ? "sq-done-a" : "sq-done-a faint"}>{answerLine(q, it, asker)}</span>
                </li>
              ))}
            </ol>
            {it.extra && <p className="sq-done-extra">«{it.extra}»</p>}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
