// Оболочка карточки решения владельца и её закрытый вид. Общие для карточек ленты (RunThread, feed/Decisions) и карточки черновика.
import { Check, PauseCircle, X } from "lucide-react";
import type { ReactNode } from "react";
import type { RunView } from "../lib/types.ts";
import { hhmm } from "../lib/format.ts";

export function CardShell({ tone, icon, title, meta, children, state }: { tone: "amber" | "lime" | "plain"; icon: ReactNode; title: ReactNode; meta?: ReactNode; children?: ReactNode; state?: string }) {
  return (
    <div className={`dcard tone-${tone} ${state && state !== "open" ? "is-closed" : ""}`}>
      <div className="dcard-head">
        <span className="dcard-icon">{icon}</span>
        <span className="dcard-title">{title}</span>
        {meta && <span className="dcard-meta">{meta}</span>}
      </div>
      {children}
    </div>
  );
}

/**
 * Исполнитель мягко остановлен будильником ведущего по лимиту (RunView.softStop, вид limit): причина словами ядра в
 * подсказке. Отметка уходит со снимком, когда исполнителю пишут новое сообщение.
 */
export function SoftStopChip({ run }: { run: { softStop?: RunView["softStop"] } | null | undefined }) {
  if (run?.softStop?.kind !== "limit") return null;
  return (
    <span className="chip chip-amber soft-stop-chip" data-tip={`${run.softStop.why} · ${hhmm(run.softStop.at)}`}>
      <PauseCircle size={11} /> остановлен по лимиту
    </span>
  );
}

export function Closed({ text, tone = "plain" }: { text: string; tone?: "plain" | "lime" | "coral" }) {
  return (
    <div className={`dcard-closed tone-${tone}`}>
      {tone === "coral" ? <X size={13} /> : <Check size={13} />} {text}
    </div>
  );
}
