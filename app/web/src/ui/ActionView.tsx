// Подробный вид одного действия: что именно увидел или сделал агент. Открывается кликом по строке ленты.
// Первый вид — изображение: вложение владельца или картинка из ответа инструмента (прочитанный файл, скриншот
// браузера). Новый вид (дифф правки, вывод команды, найденные файлы) — ещё один вариант ActionDetail и его
// компонент в VIEWS; оболочка, закрытие и место в ленте остаются общими.
// Нативный <dialog>: ловушку фокуса и закрытие по Esc даёт платформа. Рисуется порталом в body: внутри боковой
// панели фильтр размытия ломает позицию.
import { Check, ChevronDown, ChevronUp, Copy, Download, FileImage, Globe, Paperclip, RotateCw, Search, Wrench, X } from "lucide-react";
import { useDeferredValue, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { FileRef, SeenOrigin, StepDetail } from "../lib/types.ts";
import { fileState, rawUrl, sizeText } from "../lib/attachments.ts";
import { fetchStep } from "../lib/control.ts";
import { outputText } from "../lib/menu.ts";

export type ActionDetail =
  // origin — откуда картинка; step — что делал агент, словами строки ленты («читаю · shots/макет.png»)
  | { kind: "image"; file: FileRef; origin?: SeenOrigin; step?: string }
  // Полный вывод шага: ядро читает его из транскрипта по запросу (GET /api/runs/:id/steps/:stepId)
  | { kind: "output"; runId: string; stepId: string; step: string };

type ViewProps<K extends ActionDetail["kind"]> = { d: Extract<ActionDetail, { kind: K }>; close: () => void };
const VIEWS: { [K in ActionDetail["kind"]]: (p: ViewProps<K>) => ReactNode } = { image: ImageView, output: OutputView };
const TITLE: { [K in ActionDetail["kind"]]: (d: Extract<ActionDetail, { kind: K }>) => string } = {
  image: (d) => `Изображение ${d.file.name}`,
  output: (d) => `Вывод шага ${d.step}`,
};

export function ActionView({ detail, onClose }: { detail: ActionDetail | null; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = dialog.current;
    if (detail && d && !d.open) d.showModal();
  }, [detail]);
  if (!detail) return null;
  // Вид и заголовок подобраны по kind: TypeScript не связывает ключ с вариантом сам
  const View = VIEWS[detail.kind] as (p: { d: ActionDetail; close: () => void }) => ReactNode;
  const title = TITLE[detail.kind] as (d: ActionDetail) => string;
  return createPortal(
    <dialog
      ref={dialog}
      className={`lightbox lightbox-${detail.kind}`}
      aria-label={title(detail)}
      onClose={onClose}
      // клик по затемнению вокруг содержимого закрывает просмотр
      onClick={(e) => e.target === dialog.current && dialog.current?.close()}
    >
      <View d={detail} close={() => dialog.current?.close()} />
    </dialog>,
    document.body,
  );
}

const ORIGIN: Record<SeenOrigin["kind"], { label: string; icon: typeof Wrench; mono: boolean }> = {
  file: { label: "Файл", icon: FileImage, mono: true },
  browser: { label: "Страница", icon: Globe, mono: true },
  attachment: { label: "Твоё вложение", icon: Paperclip, mono: false },
  tool: { label: "Инструмент", icon: Wrench, mono: false },
};

/** Откуда агент взял картинку: значок, слово и сам источник — путь, адрес, имя. */
export function OriginLine({ origin }: { origin: SeenOrigin }) {
  const o = ORIGIN[origin.kind];
  return (
    <span className="seen-origin">
      <o.icon size={13} />
      <span className="faint">{o.label}</span>
      <span className={o.mono ? "mono seen-origin-text" : "seen-origin-text"}>{origin.text}</span>
    </span>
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
function OutputView({ d, close }: ViewProps<"output">) {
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

// Выше этого отношения высоты к ширине картинка, вписанная в экран целиком, становится нечитаемой полоской
const TALL = 2.2;

function ImageView({ d, close }: ViewProps<"image">) {
  // loading → ok; сбой загрузки: gone — файл удалён по сроку хранения, error — ядро не ответило
  const [state, setState] = useState<"loading" | "ok" | "gone" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  // Размер — натуральный, после загрузки: ядро читает его из заголовка без EXIF-поворота, и у фото с телефона
  // ширина и высота в описании файла переставлены. Длинная картинка (снимок страницы) — во всю ширину с прокруткой.
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const f = d.file;
  const failed = () => void fileState(f.id).then((s) => setState(s === "gone" ? "gone" : "error"));
  const tall = !!dims && dims.h / dims.w > TALL;
  const w = dims?.w ?? f.width;
  const h = dims?.h ?? f.height;
  return (
    <figure className="lightbox-fig">
      {state === "gone" || state === "error" ? (
        <div className="lightbox-miss" role="status">
          <b>{state === "gone" ? "Картинки уже нет" : "Картинка не загрузилась"}</b>
          <span>{state === "gone" ? "Срок хранения вышел: ядро удалило файл. В ленте осталось, откуда он был." : "Ядро не ответило. Проверь, что оно запущено, и повтори."}</span>
          {state === "error" && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setState("loading");
                setAttempt(attempt + 1);
              }}
            >
              <RotateCw size={13} /> Повторить
            </button>
          )}
        </div>
      ) : (
        <div className={`lightbox-img ${tall ? "is-tall" : ""}`} tabIndex={tall ? 0 : undefined} aria-label={tall ? "Картинка целиком, прокрутка" : undefined}>
          <img
            key={attempt}
            className={state === "ok" ? "is-ready" : ""}
            src={`${rawUrl(f.id)}${attempt ? `?r=${attempt}` : ""}`}
            alt={f.name}
            onLoad={(e) => {
              setDims({ w: e.currentTarget.naturalWidth, h: e.currentTarget.naturalHeight });
              setState("ok");
            }}
            onError={failed}
          />
        </div>
      )}
      {state === "loading" && (
        <span className="lightbox-wait faint" role="status">
          Загружаю…
        </span>
      )}
      <figcaption>
        <span className="lightbox-cap">
          <span className="clip">
            {f.name} · {sizeText(f.size)}
            {w && h ? ` · ${w}×${h}` : ""}
            {d.step ? <span className="faint"> · {d.step}</span> : null}
          </span>
          {d.origin && <OriginLine origin={d.origin} />}
        </span>
        {state === "ok" && (
          <a className="btn btn-sm" href={rawUrl(f.id)} download={f.name}>
            <Download size={13} /> Скачать
          </a>
        )}
        <button type="button" className="btn btn-ghost btn-sm" onClick={close} autoFocus>
          <X size={13} /> Закрыть
        </button>
      </figcaption>
    </figure>
  );
}
