// Просмотр файла: общая оболочка всех видов. Снимки листаются галереей всего разговора — соседний стоит рядом и едет за
// пальцем, внизу лента миниатюр (Strip.tsx); остальные файлы листаются своим списком. На виду только нужное сейчас, остальные
// действия и сведения — под «⋯». Чем показать файл, решает реестр (registry.tsx). Грузится отдельным куском.
import { ArrowLeft, Check, ChevronLeft, ChevronRight, Code, Copy, Download, Ellipsis, Eye, FileImage, FolderOpen, Globe, Paperclip, Share2, WrapText, Wrench, X } from "lucide-react";
import { Suspense, useCallback, useEffect, useId, useMemo, useState, type ReactNode } from "react";
import { sizeText } from "../../lib/attachments.ts";
import { lockedOut } from "../../lib/away.ts";
import { kindWord } from "../../lib/filetext.ts";
import { flipTo, glance, isShot, loadSource, nameOf, type Opened, type Shown, type Source } from "../../lib/files.ts";
import { PHONE } from "../../lib/phone.ts";
import { share, shareable } from "../../lib/share.ts";
import type { SeenOrigin } from "../../lib/types.ts";
import { useFlip } from "./gestures.ts";
import { Card, Miss, Wait, focusOn, useLoad } from "./parts.tsx";
import { CodeView, isTextual, viewOf, type ViewProps } from "./registry.tsx";
import { Strip } from "./Strip.tsx";

/** Просвет между соседними снимками, px. */
const GAP = 24;
/** Подпись снимка: слова агента или что он делал, когда его увидел. */
const wordsOf = (s: Source) => (s.from === "disk" ? s.caption : s.step) ?? "";

export default function FileView({ opened: { list, at }, close, back }: { opened: Opened; close: () => void; back?: () => void }) {
  const source = list[at]!;
  const { data, error, retry } = useLoad(() => loadSource(source), [source]);
  const early = useMemo(() => glance(source), [source]);
  const f = data ?? early;
  const shot = isShot(source), many = list.length > 1, gallery = shot && many;
  const [wrap, setWrap] = useState(() => matchMedia(PHONE).matches); // на телефоне длинная строка не должна уводить вбок
  // Выбранное про один файл к соседнему не переходит
  const [own, setOwn] = useState<{ of?: Source; raw?: boolean; note?: string }>({});
  const { raw, note } = own.of === source ? own : {};
  const set = useCallback((next: { raw?: boolean; note?: string }) => setOwn((o) => ({ ...(o.of === source ? o : {}), of: source, ...next })), [source]);
  useEffect(() => {
    if (!note) return;
    const t = setTimeout(() => set({ note: "" }), 4000);
    return () => clearTimeout(t);
  }, [note, set]);
  const [zoomed, setZoomed] = useState(false);
  const large = shot && zoomed;

  const [from, setFrom] = useState<"" | "next" | "prev">("");
  const can = (dir: 1 | -1) => !!list[at + dir];
  const step = (dir: 1 | -1) => {
    if (!gallery) setFrom(dir > 0 ? "next" : "prev");
    setZoomed(false);
    flipTo(at + dir);
  };
  const { root, moved, adopt } = useFlip({ step, can, close, span: gallery ? () => moved.current!.clientWidth + GAP : undefined, drop: shot && !large });
  // Файл открылся или прежний ушёл вместе с фокусом: стрелки должны листать. Кнопка листания фокус держит
  const hold = useCallback(() => {
    const on = document.activeElement;
    if (!root.current!.contains(on) || on!.closest("[inert]")) focusOn(moved.current);
  }, [root, moved]);
  useEffect(hold, [at, hold]);

  // Файла нет или он закрыт: о нём ещё можно узнать, где он лежал, но отдать нечего
  const here = !error;
  const twoFaced = here && !!f && isTextual(f) && !!viewOf(f);
  // Открыли на строке — нужен исходник с номерами, а не готовый вид
  const asCode = !!f && isTextual(f) && (twoFaced ? (raw ?? !!f.line) : true);
  const words = wordsOf(source);
  // Место под подпись стоит у всей галереи, если она бывает хоть у одного: иначе снимки прыгали бы по высоте
  const worded = useMemo(() => shot && list.some(wordsOf), [shot, list]);
  const say = (text: string) => set({ note: text });
  const reveal = data?.reveal && (() => void data.reveal!().then(() => say("Проводник открыт"), (e: Error) => say(e.message)));
  const open = { now: data, error, retry, asCode, reveal };
  const shared = { wrap, adopt, hold, onZoom: setZoomed };
  return (
    <div className={`fv ${shot ? "is-shot" : ""}`} ref={root}>
      <header className="fv-head">
        {back && <Tool icon={<ArrowLeft />} label="Назад к прошлому файлу" onClick={back} />}
        <div className="fv-title">
          <b className="clip">{f?.name ?? nameOf(source)}</b>
          <span className="faint clip num" aria-live="polite">
            {/* «Изменён» — раньше вида и веса: на узком экране обрезается конец строки */}
            {[many && `${at + 1} из ${list.length}`, data?.changed && "изменён после ответа", !gallery && data && `${kindWord(data)} · ${sizeText(data.size)}`].filter(Boolean).join(" · ") || "\u00a0"}
          </span>
        </div>
        {many && !shot && (
          <div className="fv-flip" role="group" aria-label="Соседние файлы разговора" data-flips>
            <Tool icon={<ChevronLeft />} label="Прошлый файл" onClick={() => step(-1)} disabled={!can(-1)} />
            <Tool icon={<ChevronRight />} label="Следующий файл" onClick={() => step(1)} disabled={!can(1)} />
          </div>
        )}
        {f && twoFaced && <Tool className="fv-wide" icon={asCode ? <Eye /> : <Code />} label={asCode ? "Готовый вид" : "Исходник"} onClick={() => set({ raw: !asCode })} />}
        {f && here && (
          <a className="btn btn-ghost btn-icon fv-tool fv-wide" href={f.download} download={f.name} aria-label="Скачать" title="Скачать">
            <Download />
          </a>
        )}
        {data && shot && shareable(data) && <Tool icon={<Share2 />} label="Поделиться" onClick={() => void share(data)} />}
        {f && (
          <More f={f} source={source} here={here} words={words} say={say} reveal={reveal}>
            {here && asCode && (
              <button type="button" aria-pressed={wrap} onClick={() => setWrap(!wrap)}>
                <WrapText /> Перенос строк {wrap && <Check className="fv-more-on" />}
              </button>
            )}
            {twoFaced && (
              <button type="button" className="fv-narrow" onClick={() => set({ raw: !asCode })}>
                {asCode ? <Eye /> : <Code />} {asCode ? "Готовый вид" : "Исходник"}
              </button>
            )}
          </More>
        )}
        <Tool icon={<X />} label="Закрыть" onClick={close} />
      </header>
      <div className="fv-main">
        <div className="fv-body" ref={moved} tabIndex={-1}>
          {gallery ? (
            [at - 1, at, at + 1].map(
              (i) =>
                list[i] && (
                  <div key={i} className="fv-one" style={{ transform: i === at ? undefined : `translateX(calc(${i - at} * (100% + ${GAP}px)))` }} inert={i !== at}>
                    <Pane source={list[i]} active={i === at} {...(i === at ? open : {})} {...shared} />
                  </div>
                ),
            )
          ) : (
            <div key={at} className={`fv-one ${from && `is-${from}`}`}>
              <Pane source={source} active {...open} {...shared} />
            </div>
          )}
        </div>
        {gallery && (
          <>
            <Side dir={-1} off={!can(-1)} go={step} />
            <Side dir={1} off={!can(1)} go={step} />
          </>
        )}
        <span className="fv-note" role="status">
          {note}
        </span>
      </div>
      {/* Увеличенный снимок занимает и это место */}
      {shot && !large && (gallery || worded) && (
        <footer className="fv-under">
          {worded && (
            <p className="fv-cap" title={words}>
              <span>{words}</span>
            </p>
          )}
          {gallery && <Strip list={list} at={at} />}
        </footer>
      )}
    </div>
  );
}

interface PaneProps extends Pick<ViewProps, "active" | "wrap" | "adopt" | "onZoom"> {
  source: Source;
  /** Ответ ядра об открытом файле; у соседа его нет, он рисуется по тому, что знает лента. */
  now?: Shown;
  error?: Parameters<typeof Miss>[0]["error"];
  retry?: () => void;
  asCode?: boolean;
  reveal?: () => void;
  /** Вернуть окну фокус, если он ушёл. */
  hold: () => void;
}
/** Один файл на своём месте. Что его не показать, помнит он сам: сосед грузится рядом и о своей поломке говорит только за себя. */
function Pane({ source, now, error, retry, asCode = false, reveal, hold, ...view }: PaneProps) {
  const early = useMemo(() => glance(source), [source]);
  const f = now ?? early;
  // Готовый вид не вышел — исходник ещё может: слова относятся к тому виду, который их сказал
  const [bad, setBad] = useState({ why: "", asCode });
  // Не отдал замок — после него файл просится снова
  const [again, setAgain] = useState(0);
  const onBad = useCallback((why: string) => void lockedOut().then((yes) => (yes ? setAgain((k) => k + 1) : setBad({ why, asCode }))), [asCode]);
  const Show = asCode ? CodeView : f && viewOf(f)?.Show;
  const words = (bad.asCode === asCode && bad.why) || (typeof Show === "string" ? Show : "");
  // Вместо видео встали слова — фокус ушёл вместе с ним
  useEffect(() => void (view.active && hold()), [words, error, view.active, hold]);
  if (error) return <Miss error={error} retry={retry!} />;
  if (!f) return <Wait />;
  if (words || !Show || typeof Show === "string") return <Card f={f} why={words} reveal={reveal} />;
  return (
    <Suspense fallback={<Wait />}>
      <Show key={again} f={f} source={source} bad={onBad} {...view} />
    </Suspense>
  );
}

function Tool({ icon, label, className = "", ...rest }: { icon: ReactNode; label: string; className?: string; onClick: () => void; disabled?: boolean }) {
  return (
    <button type="button" className={`btn btn-ghost btn-icon fv-tool ${className}`} aria-label={label} title={label} {...rest}>
      {icon}
    </button>
  );
}

/** Кнопка листания у края снимка: под мышь. Пальцем листают смахиванием и лентой миниатюр. */
const Side = ({ dir, off, go }: { dir: 1 | -1; off: boolean; go: (dir: 1 | -1) => void }) => (
  <button type="button" className={`fv-side ${dir > 0 ? "is-next" : "is-prev"}`} data-flips disabled={off} onClick={() => go(dir)} aria-label={dir > 0 ? "Следующий снимок" : "Прошлый снимок"}>
    {dir > 0 ? <ChevronRight /> : <ChevronLeft />}
  </button>
);

/** «⋯»: сведения о файле и действия, которые нужны не каждый раз. Нативный popover: стоит над окном и закрывается сам. */
function More({ f, source, here, words, say, reveal, children }: { f: Shown; source: Source; /** Файл на месте: его можно отдать. */ here: boolean; words: string; say: (text: string) => void; reveal?: () => void; children: ReactNode }) {
  const id = useId();
  const origin = source.from === "attachment" ? source.origin : undefined;
  return (
    <>
      <button type="button" className="btn btn-ghost btn-icon fv-tool" popoverTarget={id} aria-label="Сведения и действия" title="Сведения и действия">
        <Ellipsis />
      </button>
      <div
        id={id}
        popover="auto"
        className="fv-more"
        onClick={(e) => {
          if ((e.target as Element).closest("button, a")) e.currentTarget.hidePopover();
        }}
      >
        <div className="fv-about">
          <b>{f.name}</b>
          {words && <span>{words}</span>}
          <span className="faint">
            {[kindWord(f), f.size > 0 && sizeText(f.size), f.dims?.join("×"), f.changed && "изменён после ответа"].filter(Boolean).join(" · ")}
          </span>
          {origin && <OriginLine origin={origin} />}
          {f.path && <span className="mono faint">{f.path}</span>}
        </div>
        {children}
        {here && (
          <a className="fv-narrow" href={f.download} download={f.name}>
            <Download /> Скачать
          </a>
        )}
        {here && !isShot(source) && shareable(f) && (
          <button type="button" onClick={() => void share(f)}>
            <Share2 /> Поделиться
          </button>
        )}
        {f.path && (
          <button type="button" onClick={() => void navigator.clipboard.writeText(f.path!).then(() => say("Путь скопирован"), () => say("Путь не скопировался: буфер обмена недоступен"))}>
            <Copy /> Скопировать путь
          </button>
        )}
        {reveal && (
          <button type="button" onClick={reveal}>
            <FolderOpen /> Показать в Проводнике
          </button>
        )}
      </div>
    </>
  );
}

const ORIGIN: Record<SeenOrigin["kind"], { label: string; icon: typeof Wrench; mono: boolean }> = {
  file: { label: "Файл", icon: FileImage, mono: true },
  browser: { label: "Страница", icon: Globe, mono: true },
  attachment: { label: "Твоё вложение", icon: Paperclip, mono: false },
  tool: { label: "Инструмент", icon: Wrench, mono: false },
};

/** Откуда картинка, которую увидел агент. */
function OriginLine({ origin }: { origin: SeenOrigin }) {
  const o = ORIGIN[origin.kind];
  return (
    <span className="seen-origin">
      <o.icon size={13} />
      <span className="faint">{o.label}</span>
      <span className={o.mono ? "mono seen-origin-text" : "seen-origin-text"}>{origin.text}</span>
    </span>
  );
}
