// Общие части раздела «Доступ издалека»: строка с местом в первой настройке, кнопка с вопросом, QR-код.
import { Check } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { encode } from "uqr";
import { RowStatus, type useRowAct } from "./save.tsx";

/** Кнопка с последствием: первое нажатие спрашивает, второе делает. Передумал — вопрос уходит сам. */
export function Sure({ label, ask, onGo, busy, className = "btn btn-sm" }: { label: string; ask: string; onGo: () => void; busy?: boolean; className?: string }) {
  const [sure, setSure] = useState(false);
  const me = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!sure) return;
    const t = setTimeout(() => setSure(false), 6000);
    // На касании кнопка фокуса не получает и терять ей нечего: нажатие мимо видно только здесь
    const past = (e: PointerEvent) => !me.current?.contains(e.target as Node) && setSure(false);
    document.addEventListener("pointerdown", past);
    return () => {
      clearTimeout(t);
      document.removeEventListener("pointerdown", past);
    };
  }, [sure]);
  return (
    <button ref={me} type="button" className={sure ? "btn btn-sm btn-danger" : className} disabled={busy} onBlur={() => setSure(false)} onClick={() => (sure ? (setSure(false), onGo()) : setSure(true))}>
      {sure ? ask : label}
    </button>
  );
}

/** Место строки в первой настройке. Сделанный шаг можно поправить, до будущего ещё не дошли: у него только название. */
export interface Step {
  n: number;
  state: "done" | "now" | "later";
}

export function Row({ title, about, children, said, wide, step }: { title: ReactNode; about?: ReactNode; children?: ReactNode; said?: ReturnType<typeof useRowAct>["said"]; wide?: boolean; step?: Step }) {
  const later = step?.state === "later";
  const body = (
    <>
      <div className="set-text">
        <div className="set-name">{title}</div>
        {about && !later && <div className="set-about">{about}</div>}
      </div>
      {children && !later && <div className="set-controls">{children}</div>}
      <RowStatus said={said ?? null} />
    </>
  );
  if (!step) return <div className={`set-row ${wide ? "set-row-wide" : ""}`}>{body}</div>;
  return (
    <li className={`rem-step is-${step.state}`} aria-current={step.state === "now" ? "step" : undefined}>
      <span className="rem-n">
        {step.state === "done" ? <Check size={13} aria-hidden /> : step.n}
        {step.state === "done" && <span className="sr-only">Сделано</span>}
      </span>
      <div className={`set-row ${wide && !later ? "set-row-wide" : ""}`}>{body}</div>
    </li>
  );
}

export function Qr({ text, label }: { text: string; label: string }) {
  const { size, data } = encode(text, { ecc: "M", border: 2 });
  const d = data.flatMap((line, y) => line.flatMap((on, x) => (on ? [`M${x} ${y}h1v1h-1z`] : []))).join("");
  return (
    <svg className="rem-qr" viewBox={`0 0 ${size} ${size}`} role="img" aria-label={label} shapeRendering="crispEdges">
      <path d={d} />
    </svg>
  );
}
