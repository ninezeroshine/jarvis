// PDF. На компьютере его показывает сам браузер: листы, поиск и масштаб у него свои. Телефон так не умеет — страницы
// рисует ядро (core/pdf-pages.ts), картинка едет, когда до страницы долистали.
import { Minus, Plus } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { lockedOut } from "../../lib/away.ts";
import type { Shown } from "../../lib/files.ts";
import { touch } from "../../lib/phone.ts";
import { useZoom } from "./gestures.ts";
import { Miss, Wait, useLoad } from "./parts.tsx";
import type { ViewProps } from "./registry.tsx";

export function PdfView({ f }: ViewProps) {
  return touch() || navigator.pdfViewerEnabled === false ? <Pages f={f} /> : <Native f={f} />;
}

function Native({ f }: { f: Shown }) {
  const { data, error, pct, retry } = useLoad(async (onPct, stop) => URL.createObjectURL(new Blob([await f.blob(onPct, stop)], { type: "application/pdf" })), [f]);
  useEffect(() => () => void (data && URL.revokeObjectURL(data)), [data]);
  if (error) return <Miss error={error} retry={retry} />;
  return data ? <iframe className="fv-frame" src={data} title={f.name} /> : <Wait pct={pct} />;
}

/** Ширины картинок страницы: своей ширины на каждый масштаб не просят, иначе щипок рисовал бы их десятками. */
const WIDTHS = [600, 900, 1300, 1800, 2400];
/** На широком экране страница не шире этого. */
const SHEET = 900;
const GAP = 10;

function Pages({ f }: { f: Shown }) {
  const { data, error, retry } = useLoad(f.pdf.sheets, [f]);
  const z = useZoom({ fit: () => 1, near: () => 2.2, min: 1, max: 5 });
  /** Номера с нуля: какие страницы на экране и рядом (to не входит) и какая посередине. */
  const [seen, setSeen] = useState({ from: 0, to: 0, at: 0 });
  const width = Math.min(z.room.w, SHEET) * z.scale;
  // Чёткость догоняет масштаб, когда пальцы остановились
  const [sharp, setSharp] = useState(WIDTHS[1]!);
  useEffect(() => {
    if (!width) return;
    const t = setTimeout(() => setSharp(WIDTHS.find((w) => w >= width * Math.min(devicePixelRatio, 3) * 0.9) ?? WIDTHS.at(-1)!), 200);
    return () => clearTimeout(t);
  }, [width]);
  /** Где кончается каждая страница вместе с просветом под ней. */
  const ends = useMemo(() => {
    let sum = 0;
    return (data?.sizes ?? []).map(([w, h]) => (sum += (h / w) * width + GAP));
  }, [data, width]);
  const look = () => {
    if (!z.box || !ends.length) return;
    const { scrollTop: y, clientHeight: h } = z.box, last = ends.length - 1;
    const page = (edge: number) => (edge < ends[last]! ? ends.findIndex((e) => e > edge) : last);
    const next = { from: page(y - h), to: page(y + h * 2) + 1, at: page(y + h / 2) };
    setSeen((s) => (s.from === next.from && s.to === next.to && s.at === next.at ? s : next));
  };
  // Повернули телефон или сменили масштаб: прокрутка могла и не сдвинуться
  useLayoutEffect(look, [z.box, z.room.h, ends]); // eslint-disable-line react-hooks/exhaustive-deps
  if (error) return <Miss error={error} retry={retry} />;
  if (!data) return <Wait />;
  const { sizes, pages } = data;
  return (
    <>
      {pages > sizes.length && (
        <p className="fv-cut" role="note">
          Показаны первые {sizes.length.toLocaleString("ru-RU")} страниц из {pages.toLocaleString("ru-RU")}. Целиком — «Скачать» или Проводник.
        </p>
      )}
      <div className="fv-pic is-pdf">
        <div className="fv-pages" ref={z.setBox} tabIndex={0} role="group" aria-label={`PDF, страниц: ${pages}`} onScroll={look}>
          {/* Место занимают все страницы, а живут только те, что рядом с экраном: книга на тысячу страниц не держит тысячу картинок */}
          <div data-zoom className="fv-sheets" style={{ width, height: Math.max(0, (ends.at(-1) ?? 0) - GAP) }}>
            {width > 0 &&
              sizes.slice(seen.from, seen.to).map(([w, h], k) => {
                const i = seen.from + k;
                return <Sheet key={i} n={i + 1} top={ends[i - 1] ?? 0} height={(h / w) * width} src={f.pdf.page(i + 1, sharp)} />;
              })}
          </div>
        </div>
        <div className="fv-zoom">
          <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => z.zoomTo(z.scale / 1.4)} disabled={!z.zoomed} aria-label="Мельче">
            <Minus />
          </button>
          <span className="num" aria-live="polite">
            {seen.at + 1} из {pages}
          </span>
          <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => z.zoomTo(z.scale * 1.4)} aria-label="Крупнее">
            <Plus />
          </button>
        </div>
      </div>
    </>
  );
}

/** Одна страница. Картинка едет за экран до того, как до неё долистают, и уходит из памяти вместе со страницей. */
function Sheet({ n, top, height, src }: { n: number; top: number; height: number; src: string }) {
  const [bad, setBad] = useState(false);
  const [again, setAgain] = useState(0);
  return (
    <div className="fv-sheet" style={{ top, height }}>
      {!bad && <img src={again ? `${src}&r=${again}` : src} alt={`Страница ${n}`} draggable={false} onError={() => void lockedOut().then((yes) => (yes ? setAgain((k) => k + 1) : setBad(true)))} />}
      {bad && (
        <button type="button" className="btn btn-sm" onClick={() => (setBad(false), setAgain(again + 1))}>
          Страница {n} не загрузилась · повторить
        </button>
      )}
    </div>
  );
}
