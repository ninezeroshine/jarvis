// Разбор «От тебя» (#/waiting): лист отметок по пунктам раздела «Жду». У каждого пункта три отметки и своё поле с
// диктовкой (то же, что на листе опроса); отметку можно не ставить. Итог до отправки считается тем же правилом, что
// в ядре (core/review.ts): без слов «Сделано» и «Уже не актуально» ядро закрывает само, всё со словами уходит ведущему
// одним сообщением — автору пункта (помощнику), а пункт без автора — Джарвису. Черновик — в localStorage, переживает перезагрузку. После отправки — что закрыто, что ушло,
// и отмена закрытий, пока итог на экране. Листы опроса исполнителей сюда не входят: у них своя кнопка «открыть».
import { ArrowLeft, ArrowUpRight, Bookmark, Check, CircleSlash, Hourglass, Loader2, PenLine, RotateCcw, Send, Undo2 } from "lucide-react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { memo, useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import type { SurveyQuestion, TaskLine } from "../lib/types.ts";
import { touch } from "../lib/phone.ts";
import { href } from "../lib/router.ts";
import { leadHref } from "../lib/derive.ts";
import { announce, useStore } from "../lib/store.ts";
import { dropSaved, reviewTasks, saveReview, undoReview } from "../lib/control.ts";
import {
  REVIEW_KEY,
  REVIEW_NOTE,
  VERDICT_LABEL,
  askDraft,
  clearGroup,
  dropSent,
  emptyReview,
  fateOf,
  groupTasks,
  isMarked,
  leadFor,
  markRest,
  plainTitle,
  readReview,
  recipients,
  restOf,
  restoreSaved,
  reviewEmpty,
  reviewEntries,
  savedTo,
  sentLead,
  setAsk,
  setNote,
  tally,
  toWhom,
  toggleVerdict,
  uniqueItems,
  waitedDays,
  type AskDraft,
  type Bucket,
  type ReviewDraft,
  type ReviewLead,
  type ReviewResult,
  type Verdict,
} from "../lib/review.ts";
import type { SurveyDraft } from "../lib/survey.ts";
import { QuestionBlock } from "../ui/QuestionBlock.tsx";
import { VoiceField } from "../ui/VoiceField.tsx";
import { Reveal, ease } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";

const KEYS: Record<string, Verdict> = { "1": "done", "2": "todo", "3": "drop" };
const ICON: Record<Verdict, typeof Check> = { done: Check, todo: Hourglass, drop: CircleSlash };
const FATE: Record<Bucket, string> = { close: "закроет ядро", jarvis: "уйдёт Джарвису", keep: "останется" };
/** Судьба пункта словами: со словами — кому уйдёт (Джарвису или помощнику-автору). */
const fateText = (fate: Bucket, to: string) => (fate === "jarvis" ? `уйдёт ${to}` : FATE[fate]);

function loadDraft(): ReviewDraft {
  try {
    return readReview(localStorage.getItem(REVIEW_KEY));
  } catch {
    return emptyReview();
  }
}

const today = () => {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** Фокус на соседний пункт листа: стрелки и j/k ходят по всем группам подряд. */
function focusItem(i: number) {
  const el = document.querySelector<HTMLElement>(`[data-rv="${i}"]`);
  if (!el) return;
  el.focus();
  el.scrollIntoView({ block: "nearest" });
}

export function WaitingPage() {
  const snap = useStore((s) => s.snap);
  const all = snap?.tasks;
  const leads = snap?.leads;
  const waiting = useMemo(() => (all ? uniqueItems(all.filter((t) => !t.done && t.section === "Жду")) : null), [all]);
  // Сохранённые и отправленные пункты в лист не встают: первые ждут моего следующего сообщения, вторые — хода ведущего
  const items = useMemo(() => waiting?.filter((t) => !t.saved && !sentLead(t, leads ?? [])) ?? null, [waiting, leads]);
  const held = useMemo(() => waiting?.filter((t) => !!t.saved) ?? [], [waiting]);
  const away = useMemo(() => waiting?.filter((t) => !!sentLead(t, leads ?? [])) ?? [], [waiting, leads]);
  const sheets = snap?.runs.filter((r) => !!r.survey).length ?? 0;
  const [draft, setDraft] = useState(loadDraft);
  const [busy, setBusy] = useState<"send" | "save" | "fix" | "undo" | null>(null);
  // Отказ ядра на отправку или сохранение: причина у кнопки, черновик на месте
  const [failed, setFailed] = useState<string | null>(null);
  const [result, setResult] = useState<{ r: ReviewResult; undone?: { restored: string[]; missing: string[] } } | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);
  const top = useRef<HTMLDivElement>(null);
  const reduced = useReducedMotion();

  // Черновик — с задержкой 300 мс, как на листе опроса. Отметки к пунктам, которых нет в списке, не стираются.
  useEffect(() => {
    const t = setTimeout(() => {
      try {
        if (reviewEmpty(draft)) localStorage.removeItem(REVIEW_KEY);
        else localStorage.setItem(REVIEW_KEY, JSON.stringify(draft));
      } catch {
        // хранилище браузера переполнено или закрыто: черновик живёт до перезагрузки
      }
    }, 300);
    return () => clearTimeout(t);
  }, [draft]);

  const projects = snap?.projects;
  const groups = useMemo(() => {
    const nameOf = (key: string) => projects?.find((p) => p.name.toLowerCase() === key || p.id.toLowerCase() === `doc:${key}`)?.name ?? null;
    return items ? groupTasks(items, nameOf) : [];
  }, [items, projects]);
  const order = useMemo(() => new Map(groups.flatMap((g) => g.items).map((t, i) => [t.text, i])), [groups]);
  const sum = tally(draft, items ?? []);
  const to =useMemo(() => recipients(draft, items ?? [], leads ?? []), [draft, items, leads]);
  // «Отправить сейчас» забирает и сохранённое: на кнопке — пункты листа со словами плюс сохранённые, по адресатам
  const sendTo = useMemo(() => {
    const out = new Map(to.map((x) => [x.lead.id, { ...x }]));
    const known = leads?.length ? leads : [{ id: "jarvis", name: "Джарвис" }];
    for (const t of held) {
      const id = savedTo(t, leads ?? [])!;
      const lead = known.find((l) => l.id === id) ?? known[0]!;
      const x = out.get(lead.id) ?? out.set(lead.id, { lead, count: 0 }).get(lead.id)!;
      x.count++;
    }
    return [...out.values()].sort((a, b) => known.findIndex((l) => l.id === a.lead.id) - known.findIndex((l) => l.id === b.lead.id));
  }, [to, held, leads]);
  // Слова уходят не только Джарвису: в итоге и на кнопке — по адресатам
  const many = sendTo.some((x) => x.lead.id !== "jarvis");
  const toLine = sendTo.map((x) => `${toWhom(x.lead)} ${x.count}`).join(" · ");
  const toCount = sum.jarvis + held.length;
  const canSend = sum.close + toCount > 0;
  // Сохранять есть что, только когда в листе есть пункт со словами: без слов ядро закрывает сразу и модель не зовёт
  const canSave = sum.jarvis > 0;

  const onVerdict = useCallback((text: string, v: Verdict | null) => setDraft((d) => toggleVerdict(d, text, v)), []);
  const onNote = useCallback((text: string, note: string) => setDraft((d) => setNote(d, text, note)), []);
  const onAsk = useCallback((text: string, qs: SurveyQuestion[], next: (s: SurveyDraft) => SurveyDraft) => setDraft((d) => setAsk(d, text, qs, next)), []);

  /** Отправить сейчас (ход ведущего) или сохранить до моего следующего сообщения. */
  const submit = async (how: "send" | "save") => {
    if (busy || !items || !(how === "send" ? canSend : canSave)) return;
    const entries = reviewEntries(draft, items);
    setBusy(how);
    setFailed(null);
    let r: ReviewResult;
    try {
      r = await (how === "send" ? reviewTasks(entries) : saveReview(entries));
    } catch (e) {
      // отказ ядра или сеть: причина у кнопки и уведомлением, черновик на месте
      const why = (e as Error).message || "ядро не ответило";
      setFailed(`${how === "send" ? "Разбор не отправлен" : "Разбор не сохранён"}: ${why}. Отметки и слова на месте — попробуй ещё раз.`);
      announce({ tone: "coral", title: how === "send" ? "Разбор не отправлен" : "Разбор не сохранён", detail: why });
      return;
    } finally {
      setBusy(null);
    }
    setDraft((d) => dropSent(d, entries.map((e) => e.text)));
    setResult({ r });
    setConfirmReset(false);
    requestAnimationFrame(() => top.current?.scrollIntoView({ block: "start", behavior: reduced ? "auto" : "smooth" }));
  };
  const send = () => submit("send");

  /** «Поправить» и «Отменить сохранение»: пункты возвращаются в лист с прежними отметками. */
  const fix = async (texts?: string[]) => {
    if (busy || !waiting) return;
    setBusy("fix");
    const r = await dropSaved(texts);
    setBusy(null);
    if (r) setDraft((d) => restoreSaved(d, r.items, waiting));
  };
  const sendRef = useRef(send);
  sendRef.current = send;
  const submitKey = useCallback(() => void sendRef.current(), []);

  const undo = async () => {
    if (busy || !result?.r.id) return;
    setBusy("undo");
    const u = await undoReview(result.r.id);
    setBusy(null);
    if (u) setResult({ ...result, undone: u });
  };

  const onKey = useCallback(
    (e: KeyboardEvent<HTMLElement>, text: string) => {
      if (e.target !== e.currentTarget || e.altKey || e.metaKey) return;
      const i = order.get(text) ?? 0;
      if (e.key === "Enter" && e.ctrlKey) return e.preventDefault(), submitKey();
      if (e.ctrlKey) return;
      if (KEYS[e.key]) return e.preventDefault(), onVerdict(text, KEYS[e.key]!);
      if (e.key === "0" || e.key === "Delete" || e.key === "Backspace") return e.preventDefault(), onVerdict(text, null);
      if (e.key === "ArrowDown" || e.key === "j") return e.preventDefault(), focusItem(i + 1);
      if (e.key === "ArrowUp" || e.key === "k") return e.preventDefault(), focusItem(i - 1);
      if (e.key === "Enter") return e.preventDefault(), e.currentTarget.querySelector<HTMLTextAreaElement>(".rv-own textarea")?.focus();
    },
    [order, onVerdict, submitKey],
  );

  return (
    <div className="page rv-page" ref={top}>
      <Reveal className="page-head">
        <div>
          <a className="crumbs link" href={href.jarvis()}>
            <ArrowLeft size={13} /> Джарвис
          </a>
          <h1 className="page-title">От тебя · разбор</h1>
          <p className="page-sub">Отметь, что с каждым пунктом. Без отметки пункт останется как есть.</p>
        </div>
      </Reveal>

      <AnimatePresence initial={false}>
        {result && (
          <motion.div key="result" initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }} transition={{ duration: 0.22, ease }}>
            <Outcome result={result} busy={busy} onUndo={() => void undo()} onDone={() => setResult(null)} />
          </motion.div>
        )}
      </AnimatePresence>

      {!items ? (
        <SnapshotWait className="card" title="Список не загрузился">
          <div className="card empty faint" role="status">
            <Loader2 className="spin" size={14} /> Загружаю список…
          </div>
        </SnapshotWait>
      ) : !waiting?.length ? (
        <div className="card empty">
          <p>В «Жду» пусто — разбирать нечего.</p>
          <a className="faint link" href={href.jarvis()}>
            К Джарвису <ArrowUpRight size={12} />
          </a>
        </div>
      ) : (
        <>
          {away.length > 0 && <SentCard away={away} leads={leads ?? []} />}
          {held.length > 0 && <SavedCard held={held} leads={leads ?? []} busy={busy} onFix={(texts) => void fix(texts)} />}
          {items.length === 0 ? (
            <div className="card empty">
              <p>
                Неразобранных пунктов нет
                {held.length > 0 && ": сохранённое уйдёт с твоим следующим сообщением"}
                {away.length > 0 && `${held.length ? ", " : ": "}отправленное ждёт ответа ведущего`}.
              </p>
            </div>
          ) : (
          <>
          <Reveal i={1} className="card rv-how">
            {/* На телефоне правила занимали бы весь первый экран раньше самих пунктов */}
            <details open={!touch()}>
            <summary>Как разбирать</summary>
            <p>
              <b>Без слов</b> «Сделано» и «Уже не актуально» ядро закроет само — модель не зовётся; «Не сделано» без слов — пункт просто останется.
            </p>
            <p>
              <b>Со словами</b> пункт уйдёт тому, кто его добавил: Джарвису или помощнику (подпись «от …» у пункта). Каждому — одним сообщением, он обработает их разом и ответит коротким итогом.
            </p>
            <p>
              <b>Сохранить</b> — отдельного хода не будет: пункты со словами уйдут вместе с твоим следующим сообщением тому же ведущему, без слов ядро закроет сразу. До отправки сохранённое можно поправить.
            </p>
            {items.some((t) => t.ask) && (
              <p>
                <b>С вариантами</b> — у некоторых пунктов Джарвис приложил, что могло выйти. Выбранный вариант уйдёт ему в том же сообщении: ядро такой пункт само не закрывает, по выбранному решает Джарвис.
              </p>
            )}
            {!touch() && (
              <p className="faint rv-keys">
                <kbd>↑</kbd> <kbd>↓</kbd> пункт · <kbd>1</kbd> <kbd>2</kbd> <kbd>3</kbd> отметка · <kbd>0</kbd> снять · <kbd>Enter</kbd> к полю · <kbd>Ctrl+Enter</kbd> отправить
              </p>
            )}
            </details>
            {sheets > 0 && (
              <p className="faint">
                Опросы исполнителей ({sheets}) сюда не входят: открой их из «От тебя» на <a className="link" href={href.jarvis()}>главном экране</a>.
              </p>
            )}
          </Reveal>

          {groups.map((g) => {
            const texts = g.items.map((t) => t.text);
            const marked = g.items.filter((t) => isMarked(draft, t)).length;
            const any = texts.some((t) => draft.verdict[t]);
            const rest = any ? "Остальные" : "Все";
            return (
              <section key={g.key || "—"} className="card rv-group" aria-label={`${g.label}: ${g.items.length} пунктов`}>
                <header className="rv-group-head">
                  <span className="rv-group-name">{g.label}</span>
                  <span className="faint num rv-group-count">
                    {marked} из {g.items.length}
                  </span>
                  <div className="rv-group-actions">
                    <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => setDraft((d) => markRest(d, texts, "done"))} data-tip="Пунктам без отметки; поставленные не меняются">
                      <Check size={13} /> {rest} — сделано
                    </button>
                    <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => setDraft((d) => markRest(d, texts, "drop"))} data-tip="Пунктам без отметки; поставленные не меняются">
                      <CircleSlash size={13} /> {rest} — не актуально
                    </button>
                    {marked > 0 && (
                      <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy} onClick={() => setDraft((d) => clearGroup(d, texts))}>
                        Снять отметки
                      </button>
                    )}
                  </div>
                </header>
                <ol className="rv-list">
                  {g.items.map((t) => (
                    <Item
                      key={t.text}
                      t={t}
                      index={order.get(t.text) ?? 0}
                      verdict={draft.verdict[t.text]}
                      note={draft.note[t.text] ?? ""}
                      askRaw={draft.ask[t.text]}
                      marked={isMarked(draft, t)}
                      fate={fateOf(draft, t)}
                      to={toWhom(leadFor(t, leads ?? []))}
                      disabled={!!busy}
                      onVerdict={onVerdict}
                      onNote={onNote}
                      onAsk={onAsk}
                      onKey={onKey}
                      onSubmitKey={submitKey}
                    />
                  ))}
                </ol>
              </section>
            );
          })}
          </>
          )}

          <div className="rv-foot" role="group" aria-label="Итог разбора">
            <div className="rv-sum" aria-live="polite">
              <span className="sq-count">
                разобрано <b className="num">{sum.marked}</b> из <span className="num">{sum.total}</span>
                {held.length > 0 && (
                  <>
                    {" "}
                    · сохранено <b className="num">{held.length}</b>
                  </>
                )}
                {away.length > 0 && (
                  <>
                    {" "}
                    · ждут ведущего <b className="num">{away.length}</b>
                  </>
                )}
              </span>
              <span className="rv-sum-line">
                закрою сам: <b className="num">{sum.close}</b> · {many ? <>уйдёт: {toLine}</> : <>уйдёт Джарвису: <b className="num">{toCount}</b></>} · останется: <b className="num">{sum.keep}</b>
              </span>
              {failed && (
                <span className="coral rv-failed" role="alert">
                  {failed}
                </span>
              )}
            </div>
            <div className="sq-confirm">
              {confirmReset ? (
                <>
                  <span className="coral">Снять все отметки и слова?</span>
                  <button type="button" className="btn btn-danger" onClick={() => (setDraft(emptyReview()), setConfirmReset(false))} autoFocus>
                    <RotateCcw /> Снять
                  </button>
                  <button type="button" className="btn btn-ghost" onClick={() => setConfirmReset(false)}>
                    Не снимать
                  </button>
                </>
              ) : (
                <>
                  {sum.marked > 0 && (
                    <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={() => setConfirmReset(true)}>
                      Сбросить отметки
                    </button>
                  )}
                  <button
                    type="button"
                    className="btn"
                    disabled={!canSave || !!busy}
                    onClick={() => void submit("save")}
                    data-tip={
                      canSave
                        ? `Ход не начнётся: пункты со словами уйдут с твоим следующим сообщением ${many ? "своему ведущему" : "Джарвису"}${sum.close ? `, ${sum.close} без слов ядро закроет сразу` : ""}`
                        : "Сохранять нечего: нет пунктов со словами или выбранным вариантом. Отметки без слов ядро закрывает сразу — кнопкой справа"
                    }
                  >
                    {busy === "save" ? <Loader2 className="spin" /> : <Bookmark />} Сохранить
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary"
                    disabled={!canSend || !!busy}
                    onClick={() => void send()}
                    data-tip={!canSend ? "Отметь пункт или скажи о нём словами" : many ? `Сейчас: каждому ведущему — одно сообщение, один ход его модели: ${toLine}. Ctrl+Enter` : toCount ? `Сейчас: Джарвису уйдёт одно сообщение — один ход модели${held.length ? `, с ним и сохранённое (${held.length})` : ""}. Ctrl+Enter` : "Модель не вызывается: закроет ядро. Ctrl+Enter"}
                  >
                    {busy === "send" ? <Loader2 className="spin" /> : <Send />}
                    {many ? `Отправить · ${toLine}` : toCount ? `Отправить · Джарвису ${toCount}` : sum.close ? `Закрыть ${sum.close} · без модели` : "Отправить"}
                  </button>
                </>
              )}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

interface ItemProps {
  t: TaskLine;
  index: number;
  verdict: Verdict | undefined;
  note: string;
  /** Выбор по вариантам пункта из черновика, как лежит (сверка с вопросами — здесь). */
  askRaw: AskDraft | undefined;
  marked: boolean;
  fate: Bucket;
  /** Кому уйдут слова: «Джарвису» или «помощнику <имя>». */
  to: string;
  disabled: boolean;
  onVerdict: (text: string, v: Verdict | null) => void;
  onNote: (text: string, note: string) => void;
  onAsk: (text: string, qs: SurveyQuestion[], next: (s: SurveyDraft) => SurveyDraft) => void;
  onKey: (e: KeyboardEvent<HTMLElement>, text: string) => void;
  onSubmitKey: () => void;
}

/**
 * Один пункт: название, хвост строки, возраст и срок; варианты ответа, если Джарвис их приложил (тот же вопрос, что на
 * листе опроса); три отметки, судьба пункта по нынешнему выбору и поле слов.
 */
const Item = memo(function Item({ t, index, verdict, note, askRaw, marked, fate, to, disabled, onVerdict, onNote, onAsk, onKey, onSubmitKey }: ItemProps) {
  const title = plainTitle(t.title);
  const rest = restOf(t);
  const days = waitedDays(t.since);
  const late = t.due && t.due < today();
  const head = `rv-${index}`;
  const ask = useMemo(() => (t.ask?.length ? askDraft(askRaw, t.ask) : null), [askRaw, t.ask]);
  const change = useCallback((next: (s: SurveyDraft) => SurveyDraft) => t.ask && onAsk(t.text, t.ask, next), [onAsk, t.text, t.ask]);
  return (
    <li>
      <section className={`rv-item ${marked ? "is-marked" : ""}`} tabIndex={0} data-rv={index} aria-labelledby={head} onKeyDown={(e) => onKey(e, t.text)}>
        <div className="rv-head">
          <span className={`sq-n num ${marked ? "is-done" : ""}`} aria-hidden>
            {marked ? <Check size={12} /> : index + 1}
          </span>
          <div className="rv-body">
            <p className="rv-title" id={head}>
              {title}
            </p>
            {rest && <p className="rv-rest">{rest}</p>}
            <p className="rv-meta">
              {t.since && (
                <span>
                  с {t.since}
                  {days !== null && <span className="faint"> · {days === 0 ? "сегодня" : `${days} дн.`}</span>}
                </span>
              )}
              {t.due && <span className={late ? "amber" : ""}>{late ? `срок прошёл ${t.due}` : `срок ${t.due}`}</span>}
              {t.author && <span className="faint">от {t.author}</span>}
              {t.sent?.cut && <span className="coral">отправлял — ход ведущего оборвался, пункт не разобран</span>}
              <span className={`rv-fate is-${fate}`}>{fateText(fate, to)}</span>
            </p>
          </div>
        </div>
        {t.ask && ask && (
          <ol className="sq-list rv-ask" aria-label={`Что вышло: ${title}`}>
            {t.ask.map((q, i) => (
              <li key={q.id}>
                <QuestionBlock n={i + 1} q={q} draft={ask} onChange={change} disabled={disabled} onSubmitKey={onSubmitKey} delegate={false} label={`Свой ответ: ${q.text}`} />
              </li>
            ))}
          </ol>
        )}
        <div className="rv-verdicts" role="group" aria-label={`Отметка: ${title}`}>
          {(["done", "todo", "drop"] as const).map((v, i) => {
            const Icon = ICON[v];
            const on = verdict === v;
            return (
              <button key={v} type="button" className={`rv-v ${on ? "is-picked" : ""}`} aria-pressed={on} disabled={disabled} onClick={() => onVerdict(t.text, v)} data-tip={`Клавиша ${i + 1}${on ? " · ещё раз — снять" : ""}`}>
                <Icon size={13} /> {VERDICT_LABEL[v]}
              </button>
            );
          })}
        </div>
        <div className="rv-own">
          <VoiceField value={note} onChange={(s) => onNote(t.text, s)} max={REVIEW_NOTE} placeholder={`Своими словами — уйдёт ${to}…`} label={`Слова о пункте: ${title}`} disabled={disabled} onSubmitKey={onSubmitKey} />
        </div>
      </section>
    </li>
  );
});

/** Итог отправки словами: что закрыло ядро, что ушло Джарвису, что не найдено; отмена закрытий одним действием. */
function Outcome({ result, busy, onUndo, onDone }: { result: { r: ReviewResult; undone?: { restored: string[]; missing: string[] } }; busy: string | null; onUndo: () => void; onDone: () => void }) {
  const { r, undone } = result;
  const done = r.closed.filter((c) => c.verdict === "done");
  const drop = r.closed.filter((c) => c.verdict === "drop");
  return (
    <section className="card rv-result" aria-live="polite">
      <header className="rv-result-head">
        <Check size={15} className="lime" />
        <span className="card-title">{r.saved ? "Разбор сохранён" : "Разбор отправлен"}</span>
      </header>
      {undone ? (
        <p>
          Вернул в «Жду»: <b className="num">{undone.restored.length}</b>
          {undone.missing.length > 0 && <span className="amber"> · не вернул (строку уже изменили): {undone.missing.map(plainTitle).join("; ")}</span>}
          {r.sent > 0 && <span className="faint"> · {r.to ? "ведущие узнают" : "Джарвис узнает"} об отмене со следующим сообщением</span>}
        </p>
      ) : (
        r.closed.length > 0 && (
          <div className="rv-result-block">
            <p>
              Ядро закрыло само: <b className="num">{r.closed.length}</b>
            </p>
            <ul className="rv-result-list">
              {done.map((c) => (
                <li key={`d${c.title}`}>
                  <Check size={12} className="faint" /> {plainTitle(c.title)}
                </li>
              ))}
              {drop.map((c) => (
                <li key={`x${c.title}`}>
                  <CircleSlash size={12} className="faint" /> {plainTitle(c.title)} <span className="faint">· не актуально</span>
                </li>
              ))}
            </ul>
          </div>
        )
      )}
      <p>
        {r.saved ? (
          r.saved.length ? (
            // ход не начат: отметки ждут моего сообщения ведущему
            <>
              Ход не начат. Уйдёт с твоим следующим сообщением:{" "}
              {r.saved.map((x, i) => (
                <span key={x.id}>
                  {i > 0 && " · "}
                  {x.id === "jarvis" ? "Джарвису" : `помощнику ${x.name}`} <b className="num">{x.count}</b>
                </span>
              ))}{" "}
              —{" "}
              <a className="link" href={leadHref(r.saved[0]!.id)}>
                написать <ArrowUpRight size={12} />
              </a>
            </>
          ) : (
            <span className="faint">Пунктов со словами не было — ждать нечего, модель не вызывалась.</span>
          )
        ) : r.to ? (
          // ушло и помощникам: каждому своё сообщение, ответ — в его вкладке
          r.to.map((x, i) => (
            <span key={x.id}>
              {i > 0 && " · "}
              {x.id === "jarvis" ? "Джарвису" : `Помощнику ${x.name}`}: <b className="num">{x.count}</b> —{" "}
              <a className="link" href={leadHref(x.id)}>
                ответ в разговоре <ArrowUpRight size={12} />
              </a>
            </span>
          ))
        ) : r.sent > 0 ? (
          <>
            Джарвису ушло одним сообщением: <b className="num">{r.sent}</b> —{" "}
            <a className="link" href={href.jarvis()}>
              ответ в разговоре <ArrowUpRight size={12} />
            </a>
          </>
        ) : (
          <span className="faint">Джарвису ничего не ушло — модель не вызывалась.</span>
        )}
      </p>
      {!r.saved && r.sent > 0 && !undone && <p className="faint">Отправленные пункты ниже и на главной помечены «ждёт разбора»: пометка снимется, когда ведущий их закроет, снимет или ответит.</p>}
      {r.kept > 0 && <p className="faint">Остались как были: {r.kept}</p>}
      {r.missing.length > 0 && (
        <p className="amber">
          Не тронуты — пункт изменился, пока ты разбирал: {r.missing.join("; ")}. Отметь их заново по новому тексту.
        </p>
      )}
      <div className="sq-confirm rv-result-actions">
        {r.id && !undone && (
          <button type="button" className="btn" disabled={!!busy} onClick={onUndo} data-tip="Вернуть в «Жду» всё, что закрыло ядро">
            {busy === "undo" ? <Loader2 className="spin" /> : <Undo2 />} Отменить закрытия · {r.closed.length}
          </button>
        )}
        <button type="button" className="btn btn-ghost" disabled={!!busy} onClick={onDone}>
          Готово
        </button>
      </div>
    </section>
  );
}

/**
 * Отправленные пункты: ушли ведущему со словами или выбранным вариантом и ждут его хода. Только показ — поправить
 * нечего: ведущий уже читает. Пометку снимает ядро, когда ведущий пункт закрыл, снял, переписал или ответил.
 */
function SentCard({ away, leads }: { away: TaskLine[]; leads: ReviewLead[] }) {
  return (
    <section className="card rv-result rv-saved" aria-label="Отправленный разбор">
      <header className="rv-result-head">
        <Send size={15} className="lime" />
        <span className="card-title">Отправлено · {away.length}</span>
        <span className="faint">ждут разбора у ведущего</span>
      </header>
      <ul className="rv-result-list">
        {away.map((t) => {
          const lead = sentLead(t, leads)!;
          return (
            <li key={t.text} className="rv-saved-item">
              <span className="rv-saved-text">
                {plainTitle(t.title)}
                <span className="faint"> · ушло {toWhom(lead)}, ждёт разбора</span>
              </span>
              <a className="btn btn-sm btn-ghost" href={leadHref(lead.id)} data-tip="Ответ ведущего — в его разговоре">
                разговор <ArrowUpRight size={12} />
              </a>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * Сохранённые пункты: они уже разобраны и ждут моего следующего сообщения ведущему. «Поправить» возвращает пункт в лист
 * с прежними отметками, «Отменить сохранение» — все пункты; закрытое ядром при сохранении не возвращается — для этого
 * отмена закрытий в итоге.
 */
function SavedCard({ held, leads, busy, onFix }: { held: TaskLine[]; leads: ReviewLead[]; busy: string | null; onFix: (texts?: string[]) => void }) {
  const per = new Map<string, number>();
  for (const t of held) per.set(savedTo(t, leads)!, (per.get(savedTo(t, leads)!) ?? 0) + 1);
  const known = leads.length ? leads : [{ id: "jarvis", name: "Джарвис" }];
  const whom = [...per.entries()].map(([id, n]) => `${toWhom(known.find((l) => l.id === id) ?? known[0]!)} ${n}`).join(" · ");
  return (
    <section className="card rv-result rv-saved" aria-label="Сохранённый разбор">
      <header className="rv-result-head">
        <Bookmark size={15} className="faint" />
        <span className="card-title">Сохранено · {held.length}</span>
        <span className="faint">уйдёт с твоим следующим сообщением: {whom}</span>
      </header>
      <ul className="rv-result-list">
        {held.map((t) => (
          <li key={t.text} className="rv-saved-item">
            <span className="rv-saved-text">
              {plainTitle(t.title)}
              <span className="faint">
                {" "}
                · {t.saved!.verdict ? VERDICT_LABEL[t.saved!.verdict] : "без отметки"}
                {t.saved!.note ? ` · «${t.saved!.note}»` : ""}
                {t.saved!.answers?.length ? " · выбран вариант" : ""}
              </span>
            </span>
            <button type="button" className="btn btn-sm btn-ghost" disabled={!!busy} onClick={() => onFix([t.text])} data-tip="Вернуть пункт в лист с этими отметками">
              <PenLine size={12} /> Поправить
            </button>
          </li>
        ))}
      </ul>
      <div className="sq-confirm rv-result-actions">
        <button type="button" className="btn btn-sm" disabled={!!busy} onClick={() => onFix()} data-tip="Все сохранённые пункты вернутся в лист с отметками — их можно отправить, сохранить заново или сбросить">
          {busy === "fix" ? <Loader2 className="spin" /> : <Undo2 />} Отменить сохранение
        </button>
      </div>
    </section>
  );
}
