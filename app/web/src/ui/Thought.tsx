// Мысли агента: живая — текстом, пока идёт; законченная — строкой «думал N с», раскрывается кликом. Это сводка, которую
// отдаёт программа, а не полный ход рассуждения.
import { Brain, ChevronDown } from "lucide-react";
import { useLayoutEffect, useRef } from "react";
import type { RunItem } from "../lib/types.ts";
import { gist, secs, thoughtLabel } from "../lib/feed.ts";
import { useNow } from "./primitives.tsx";

export function ThoughtRow({ text, ms, open, onToggle, className = "th-step" }: { text: string; ms?: number; open: boolean; onToggle: () => void; className?: string }) {
  return (
    <div className="th-thought">
      <button type="button" className={`${className} is-think`} onClick={onToggle} aria-expanded={open}>
        <span className="th-step-icon">
          <Brain size={13} />
        </span>
        <span className="th-step-name">{thoughtLabel(ms)}</span>
        {!open && <span className="clip faint">{gist(text)}</span>}
        <ChevronDown size={13} className="th-turn" />
      </button>
      {open && <div className="th-thought-text">{text}</div>}
    </div>
  );
}

/** Идущая мысль: видны последние строки, старые уходят вверх. full — без ограничения высоты. */
export function LiveThought({ it, full }: { it: Extract<RunItem, { k: "think" }>; full: boolean }) {
  const now = useNow(1000);
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [it.text]);
  return (
    <div className="th-thought is-live">
      <div className="th-step is-think is-run">
        <span className="th-step-icon">
          <Brain size={13} />
        </span>
        <span className="th-step-name">думает</span>
        <span className="faint num">{secs(now - it.t)}</span>
      </div>
      <div ref={box} className={`th-thought-text ${full ? "" : "is-tail"}`}>
        {it.text}
      </div>
    </div>
  );
}
