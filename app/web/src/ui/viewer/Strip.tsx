// Лента миниатюр под снимком: все снимки разговора по порядку. Нарисованы только те, что на экране и рядом: в разговоре их
// бывают сотни. Открытый стоит посередине.
import { Film, Image as ImageIcon, Play } from "lucide-react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import { flipTo, isClip, nameOf, shotThumb, type Source } from "../../lib/files.ts";
import { calm } from "./grow.ts";

/** Шаг ленты, px: миниатюра и промежуток (.fv-cell в viewer.css). */
const STEP = 52;
/** Столько миниатюр за краем рисуется заранее. */
const AHEAD = 3;
/** Дальше этого лента не едет через все миниатюры, а встаёт сразу. */
const FAR = 14;

export function Strip({ list, at }: { list: readonly Source[]; at: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [seen, setSeen] = useState<[number, number]>([at, at]);
  const look = () => {
    const el = box.current!, middle = el.scrollLeft / STEP, half = el.clientWidth / 2 / STEP + AHEAD;
    const from = Math.max(0, Math.floor(middle - half)), to = Math.min(list.length - 1, Math.ceil(middle + half));
    setSeen((s) => (s[0] === from && s[1] === to ? s : [from, to]));
  };
  const was = useRef<number>(undefined);
  useLayoutEffect(() => {
    const el = box.current!, near = was.current !== undefined && Math.abs(at - was.current) < FAR && !calm();
    was.current = at;
    el.scrollTo({ left: at * STEP, behavior: near ? "smooth" : "instant" });
    look();
    // Фокус стоял на прошлой миниатюре — он идёт за снимком
    if (el.contains(document.activeElement)) el.querySelector<HTMLElement>("[aria-current=true]")?.focus({ preventScroll: true });
  }, [at]); // eslint-disable-line react-hooks/exhaustive-deps
  // Окно появляется после ленты, а до него прокручивать нечего: место открытого ставит первый же замер, и поворот телефона тоже
  useLayoutEffect(() => {
    const sizes = new ResizeObserver(() => {
      box.current!.scrollLeft = was.current! * STEP;
      look();
    });
    sizes.observe(box.current!);
    return () => sizes.disconnect();
  }, [list]); // eslint-disable-line react-hooks/exhaustive-deps
  const cells = [];
  // Открытый рисуется и тогда, когда ленту увели от него: на нём держится фокус
  for (let i = 0; i < list.length; i++) if ((i >= seen[0] && i <= seen[1]) || i === at) cells.push(<Cell key={i} s={list[i]!} i={i} of={list.length} on={i === at} />);
  return (
    <div className="fv-strip" data-flips ref={box} role="group" aria-label="Все снимки разговора" onScroll={look} onWheel={(e) => !e.shiftKey && (box.current!.scrollLeft += e.deltaY)}>
      <div className="fv-cells" style={{ width: list.length * STEP }}>
        {cells}
      </div>
    </div>
  );
}

const Cell = memo(function Cell({ s, i, of, on }: { s: Source; i: number; of: number; on: boolean }) {
  const [bad, setBad] = useState(false);
  const { img, clip } = shotThumb(s);
  const Icon = isClip(s) ? Film : ImageIcon;
  return (
    <button type="button" className="fv-cell" style={{ left: i * STEP }} aria-current={on} tabIndex={on ? 0 : -1} aria-label={`${i + 1} из ${of}: ${nameOf(s)}`} onClick={() => flipTo(i)}>
      {bad || (!img && !clip) ? <Icon size={16} /> : img ? <img src={img} alt="" decoding="async" draggable={false} onError={() => setBad(true)} /> : <video src={clip} preload="metadata" muted playsInline tabIndex={-1} onError={() => setBad(true)} />}
      {!bad && isClip(s) && <Play size={12} className="fv-cell-play" />}
    </button>
  );
});
