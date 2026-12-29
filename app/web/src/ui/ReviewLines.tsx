// Строки фрагмента с номерами. С pick номер — кнопка: клик ставит замечание к строке, протяжка или Shift — к нескольким.
// С клавиатуры весь фрагмент — одна остановка Tab: стрелки ходят по строкам, Shift со стрелкой берёт несколько, Enter пишет.
import { useEffect, useRef, useState, type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import type { HunkView } from "../../../core/changes-types.ts";
import { goneOf, numberOf } from "../lib/remark-text.ts";

const TONE = { "+": "dl-add", "-": "dl-del", " ": "" } as const;
const SAID = { "+": ", добавлена", "-": ", удалена", " ": "" } as const;

export function ReviewLines({ hunk, label, pick, after }: { hunk: HunkView; label: string; pick?: (from: number, to: number) => void; after?: (line: number) => ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const [cur, setCur] = useState(0);
  const [range, setRange] = useState<{ a: number; b: number } | null>(null);
  const drag = useRef<{ a: number; b: number } | null>(null);
  const [lo, hi] = range ? [Math.min(range.a, range.b), Math.max(range.a, range.b)] : [-1, -1];
  // Строк стало меньше (исполнитель поправил ещё раз) — остановка Tab не должна пропасть
  const stop = Math.min(cur, hunk.lines.length - 1);

  const done = (r: { a: number; b: number }) => {
    setRange(null);
    pick?.(Math.min(r.a, r.b), Math.max(r.a, r.b));
  };
  const finish = useRef(done);
  finish.current = done;
  // Кнопку мыши могут отпустить где угодно, в том числе за краем фрагмента
  useEffect(() => {
    const up = () => {
      const r = drag.current;
      drag.current = null;
      if (r) finish.current(r);
    };
    const stopDrag = () => {
      drag.current = null;
      setRange(null);
    };
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", stopDrag);
    return () => {
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", stopDrag);
    };
  }, []);

  const down = (e: PointerEvent, i: number) => {
    if (e.button !== 0) return;
    drag.current = { a: e.shiftKey ? cur : i, b: i };
    if (!e.shiftKey) setCur(i);
    setRange(drag.current);
  };
  const over = (i: number) => {
    if (!drag.current) return;
    drag.current = { ...drag.current, b: i };
    setRange(drag.current);
  };
  const key = (e: KeyboardEvent, i: number) => {
    const to = e.key === "ArrowDown" ? i + 1 : e.key === "ArrowUp" ? i - 1 : e.key === "Home" ? 0 : e.key === "End" ? hunk.lines.length - 1 : null;
    if (to !== null) {
      e.preventDefault();
      const next = Math.max(0, Math.min(hunk.lines.length - 1, to));
      setRange(e.shiftKey ? { a: range?.a ?? i, b: next } : null);
      setCur(next);
      box.current?.querySelector<HTMLElement>(`[data-line="${next}"]`)?.focus();
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      done(range ?? { a: i, b: i });
    } else if (e.key === "Escape" && range) {
      e.stopPropagation();
      setRange(null);
    }
  };

  return (
    <div ref={box} className={`rv-lines mono ${range ? "is-picking" : ""}`} role="group" aria-label={label}>
      {hunk.lines.map((l, i) => {
        const n = numberOf(l);
        const said = `${SAID[l.op]}${goneOf(l) ? ", в файле её уже нет" : ""}`;
        return (
          <div key={i} className="rv-row">
            <div className={`rv-line ${TONE[l.op]} ${goneOf(l) ? "is-gone" : ""} ${i >= lo && i <= hi ? "is-picked" : ""}`} onPointerEnter={() => over(i)}>
              {pick ? (
                <button
                  type="button"
                  className="rv-no num"
                  data-line={i}
                  tabIndex={i === stop ? 0 : -1}
                  aria-label={`${n === undefined ? "Строка" : `Строка ${n}`}${said}: ${l.text.trim().slice(0, 120) || "пустая"}. Написать замечание`}
                  onPointerDown={(e) => down(e, i)}
                  onKeyDown={(e) => key(e, i)}
                  // Экранный диктор нажимает кнопку без указателя и клавиш
                  onClick={(e) => e.detail === 0 && done(range ?? { a: i, b: i })}
                >
                  {n ?? "·"}
                </button>
              ) : (
                <span className="rv-no num">{n ?? "·"}</span>
              )}
              <code>
                <span className="rv-op">{l.op}</span>
                {l.text}
                {l.bare && <span className="faint"> ⏎ нет перевода строки в конце</span>}
              </code>
            </div>
            {after?.(i)}
          </div>
        );
      })}
      {hunk.lines.some(goneOf) && <p className="rv-cut faint">Строк без номера в файле уже нет: их поменяли после исполнителя.</p>}
      {!!hunk.cut &&<p className="rv-cut faint">Ещё {hunk.cut} строк не показано: фрагмент слишком длинный.</p>}
    </div>
  );
}
