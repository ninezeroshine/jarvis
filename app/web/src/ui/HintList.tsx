// Список подсказок над полем ввода: «@» — файлы, «/» — скиллы и команды. Фокус остаётся в поле, клавиши списку отдаёт
// Composer; сам список — слой поверх страницы, как выпадающее меню (класс .smenu-pop знает lib/layers.ts).
import { FileText, Sparkles } from "lucide-react";
import { useLayoutEffect, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Hint, Token } from "../lib/find.ts";

interface Props {
  id: string;
  kind: Token["kind"];
  hints: Hint[];
  sel: number;
  note?: string;
  anchor: RefObject<HTMLElement | null>;
  onSelect: (i: number) => void;
  onPick: (h: Hint) => void;
}

export function HintList({ id, kind, hints, sel, note, anchor, onSelect, onPick }: Props) {
  const [pos, setPos] = useState<{ left: number; width: number; bottom?: number; top?: number; maxHeight: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(r.width, 560), left = Math.min(r.left, window.innerWidth - width - 12);
      const below = window.innerHeight - r.bottom;
      // Над полем; места там нет (окно новой сессии на низком экране) — под ним
      const next = r.top > 200 || r.top > below ? { left, width, bottom: window.innerHeight - r.top + 8, maxHeight: Math.min(340, r.top - 20) } : { left, width, top: r.bottom + 8, maxHeight: Math.min(340, below - 20) };
      setPos((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next));
    };
    place();
    // Поле растёт с текстом, страница под списком прокручивается
    const seen = new ResizeObserver(place);
    if (anchor.current) seen.observe(anchor.current);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, { capture: true, passive: true });
    return () => {
      seen.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, { capture: true });
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  useLayoutEffect(() => {
    document.getElementById(`${id}-${sel}`)?.scrollIntoView({ block: "nearest" });
  }, [sel, hints, pos !== null]); // eslint-disable-line react-hooks/exhaustive-deps

  if (!pos) return null;
  const Icon = kind === "@" ? FileText : Sparkles;
  return createPortal(
    // Нажатие мышью не уводит фокус из поля, иначе список закрылся бы раньше выбора
    <div className="smenu-pop hints" style={pos} onMouseDown={(e) => (e.preventDefault(), e.stopPropagation())}>
      {hints.length > 0 && (
        <div className="smenu-list" id={id} role="listbox" aria-label={kind === "@" ? "Файлы проекта" : "Скиллы и команды"}>
          {hints.map((h, i) => (
            <div key={h.key} id={`${id}-${i}`} role="option" aria-disabled={!!h.blocked} aria-selected={i === sel} className={`smenu-item hint ${i === sel ? "is-focused" : ""}`} onMouseMove={(e) => (e.movementX || e.movementY) && onSelect(i)} onClick={() => onPick(h)}>
              <Icon size={14} className="faint" />
              <span className="hint-name">{h.title}</span>
              <span className="hint-about clip" title={h.about}>{h.blocked && `${h.blocked} · `}{h.about}</span>
            </div>
          ))}
        </div>
      )}
      {note && (
        <div className="hint-note" role="status">
          {note}
        </div>
      )}
    </div>,
    document.body,
  );
}
