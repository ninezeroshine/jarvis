// Полный вывод шага: что агент выполнил и что получил. Открывается из строки ленты и её меню; картинку, которую агент увидел,
// показывает общий просмотрщик файлов (ui/FileViewer.tsx).
// Нативный <dialog>: ловушку фокуса и закрытие по Esc даёт платформа. Рисуется порталом в body: внутри боковой
// панели фильтр размытия ломает позицию.
import { Check, ChevronDown, ChevronUp, Copy, RotateCw, Search, X } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { StepDetail } from "../lib/types.ts";
import { sizeText } from "../lib/attachments.ts";
import { fetchStep } from "../lib/control.ts";
import { outputText } from "../lib/menu.ts";

/** Чей вывод: ядро читает его из транскрипта по запросу (GET /api/runs/:id/steps/:stepId). step — шаг словами строки ленты. */
export interface StepOutput {
  runId: string;
  stepId: string;
  step: string;
}

export function ActionView({ detail, onClose }: { detail: StepOutput | null; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (detail && d && !d.open) d.showModal();
  }, [detail]);
  if (!detail) return null;
  return createPortal(
    <dialog
      ref={dialog}
      className="lightbox lightbox-output"
      aria-label={`Вывод шага ${detail.step}`}
      onClose={onClose}
      // клик по затемнению вокруг содержимого закрывает просмотр
      onClick={(e) => e.target === dialog.current && dialog.current?.close()}
    >
      <OutputView d={detail} close={() => dialog.current?.close()} />
    </dialog>,
    document.body,
  );
}

/** Сколько совпадений поиска подсвечивать: больше — тормозит разметка длинного вывода, счёт при этом честный. */
const MARKS_MAX = 2000;

/** Кнопка копирования с ответом на месте: «Скопировано» на мгновение или причина сбоя подсказкой. */
function CopyButton({ text, label }: { text: string; label: string }) {
  const [state, setState] = useState<"idle" | "done" | "fail">("idle");
  return (
    <button
      type="button"
      className="btn btn-sm"
      data-tip={state === "fail" ? "Буфер обмена недоступен" : undefined}
      onClick={() =>
        navigator.clipboard.writeText(text).then(
          () => (setState("done"), setTimeout(() => setState("idle"), 1200)),
          () => setState("fail"),
        )
      }
    >
      {state === "done" ? <Check size={13} /> : <Copy size={13} />} {state === "done" ? "Скопировано" : state === "fail" ? "Не скопировалось" : label}
    </button>
  );
}

/** Позиции совпадений без учёта регистра. */
function findAll(text: string, q: string): number[] {
  if (!q) return [];
  const t = text.toLowerCase();
  const n = q.toLowerCase();
  const out: number[] = [];
  for (let i = t.indexOf(n); i !== -1; i = t.indexOf(n, i + n.length)) out.push(i);
  return out;
}

/** Текст с подсвеченными совпадениями; base — номер первого совпадения этого куска в общем счёте. */
function Marked({ text, hits, len, base, current }: { text: string; hits: number[]; len: number; base: number; current: number }) {
  if (!hits.length || !len) return <>{text}</>;
  const parts: ReactNode[] = [];
  let at = 0;
  hits.forEach((h, i) => {
    const k = base + i;
    if (k >= MARKS_MAX) return;
    parts.push(text.slice(at, h));
    parts.push(
      <mark key={h} className={k === current ? "is-current" : ""} data-hit={k}>
        {text.slice(h, h + len)}
      </mark>,
    );
    at = h + len;
  });
  parts.push(text.slice(at));
  return <>{parts}</>;
}

/**
 * Полный вывод шага: что агент выполнил (команда, путь, адрес — целиком) и что получил. Длинный вывод — начало и конец
 * с пометкой посередине; поиск по обоим кускам, Enter — следующее совпадение, Shift+Enter — предыдущее.
 */
function OutputView({ d, close }: { d: StepOutput; close: () => void }) {
  // loading → данные; error — ядро не ответило (можно повторить); у данных свои состояния: ok, running, gone
  const [data, setData] = useState<StepDetail | "loading" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const [query, setQuery] = useState("");
  const q = useDeferredValue(query.trim());
  const [current, setCurrent] = useState(0);
  const body = useRef<HTMLDivElement>(null);
  useEffect(() => {
    let live = true;
    setData("loading");
    fetchStep(d.runId, d.stepId).then(
      (v) => live && setData(v),
      () => live && setData("error"),
    );
    return () => {
      live = false;
    };
  }, [d.runId, d.stepId, attempt]);

  const step = typeof data === "object" ? data : null;
  const head = step?.output ?? "";
  const tail = step?.outputTail ?? "";
  const hitsHead = useMemo(() => findAll(head, q), [head, q]);
  const hitsTail = useMemo(() => findAll(tail, q), [tail, q]);
  const total = hitsHead.length + hitsTail.length;
  const reachable = Math.min(total, MARKS_MAX);
  useEffect(() => setCurrent(0), [q]);
  useEffect(() => {
    if (!reachable) return;
    body.current?.querySelector(`mark[data-hit="${current}"]`)?.scrollIntoView({ block: "center" });
  }, [current, reachable, q]);
  const step1 = (dir: 1 | -1) => reachable && setCurrent((c) => (c + dir + reachable) % reachable);

  const what = step?.command ?? step?.path ?? step?.url;
  const gap = step?.outputTail !== undefined ? (step.total !== undefined && step.total > 0 ? step.total - head.length - tail.length : null) : null;
  return (
    <div className="lightbox-fig step-view">
      <header className="step-head">
        <div className="step-title clip">
          <b>Вывод шага</b> <span className="faint">· {d.step}</span>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={close} autoFocus>
          <X size={13} /> Закрыть
        </button>
      </header>
      {data === "loading" ? (
        <div className="step-miss faint" role="status">
          Загружаю из транскрипта…
        </div>
      ) : data === "error" ? (
        <div className="lightbox-miss" role="status">
          <b>Вывод не загрузился</b>
          <span>Ядро не ответило. Проверь, что оно запущено, и повтори.</span>
          <button type="button" className="btn btn-sm" onClick={() => setAttempt(attempt + 1)}>
            <RotateCw size={13} /> Повторить
          </button>
        </div>
      ) : (
        <>
          {what && (
            <section className="step-what">
              <span className="faint">{step!.command ? "Команда" : step!.path ? "Путь" : "Адрес"}</span>
              <pre className="mono">{what}</pre>
              <CopyButton text={what} label={step!.command ? "Скопировать команду" : step!.path ? "Скопировать путь" : "Скопировать адрес"} />
            </section>
          )}
          {data.state === "gone" ? (
            <div className="lightbox-miss" role="status">
              <b>Данных шага уже нет</b>
              <span>{data.why}</span>
            </div>
          ) : data.state === "running" ? (
            <div className="step-miss faint" role="status">
              Шаг ещё выполняется: вывода пока нет. Открой позже.
            </div>
          ) : (
            <>
              <div className="step-bar">
                <label className="step-search">
                  <Search size={13} />
                  <input
                    type="search"
                    value={query}
                    placeholder="Найти в выводе"
                    aria-label="Найти в выводе"
                    onChange={(e) => setQuery(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key !== "Enter") return;
                      e.preventDefault();
                      step1(e.shiftKey ? -1 : 1);
                    }}
                  />
                </label>
                {q && (
                  <span className="faint step-count" aria-live="polite">
                    {total ? `${Math.min(current + 1, reachable)} из ${total}${total > MARKS_MAX ? ` · подсвечены первые ${MARKS_MAX}` : ""}` : "не найдено"}
                  </span>
                )}
                {q && reachable > 1 && (
                  <>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => step1(-1)} aria-label="Предыдущее совпадение">
                      <ChevronUp size={13} />
                    </button>
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => step1(1)} aria-label="Следующее совпадение">
                      <ChevronDown size={13} />
                    </button>
                  </>
                )}
                <span className="step-meta faint">
                  {data.err ? <span className="coral">ошибка · </span> : null}
                  {data.total === -1 ? `больше ${sizeText(16 * 1024 * 1024)}` : `${(data.total ?? 0).toLocaleString("ru-RU")} знаков`}
                  {data.sub ? " · субагент" : ""}
                </span>
                <CopyButton text={outputText(data)} label={data.outputTail !== undefined ? "Скопировать показанное" : "Скопировать вывод"} />
              </div>
              {data.source === "saved" && <p className="step-note faint">Вывод большой: он сохранён файлом, агент видел начало. Здесь — целиком.</p>}
              <div className="step-out" ref={body} tabIndex={0} aria-label="Вывод шага">
                {head ? (
                  <pre className="mono">
                    <Marked text={head} hits={hitsHead} len={q.length} base={0} current={current} />
                  </pre>
                ) : (
                  <p className="faint">Инструмент ничего не вывел.</p>
                )}
                {data.outputTail !== undefined && (
                  <>
                    <div className="step-gap" role="note">
                      Вывод слишком большой: показаны начало и конец{gap ? `, середина — ${gap.toLocaleString("ru-RU")} знаков — вырезана` : data.bytes ? ` файла ${sizeText(data.bytes)}` : ""}
                    </div>
                    <pre className="mono">
                      <Marked text={tail} hits={hitsTail} len={q.length} base={hitsHead.length} current={current} />
                    </pre>
                  </>
                )}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}
