// Метки над полем: с чем пойдёт ближайшее сообщение — глубже или быстрее (lib/turn.ts). Крестик снимает; пока программа
// включает режим — это видно; включить сейчас нельзя — причина рядом, до отправки.
import { Brain, Loader2, X, Zap } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { ReactNode } from "react";
import { levelTitle } from "../../../core/engines/modes.ts";
import type { Turn } from "../lib/turn.ts";
import { ease } from "./primitives.tsx";

export function TurnChips({ turn }: { turn: Turn }) {
  const { deep, fast, sending, toggle } = turn;
  const pick = deep?.pick;
  return (
    <AnimatePresence initial={false}>
      {deep?.on && pick && (
        <Mark key="deep" icon={<Brain size={11} />} label="Глубже · этот ход" name="Подумать глубже" sending={sending ? "программа меняет уровень…" : ""} why={"why" in pick ? pick.why : ""} onDrop={() => toggle("deep")}>
          {"level" in pick && `уровень ${levelTitle(pick.level)}, следующий ход — как прежде`}
        </Mark>
      )}
      {fast?.on && (
        <Mark key="fast" icon={<Zap size={11} />} label="Быстро · этот ход" name="Быстро" sending={sending ? "программа включает скорость…" : ""} why={fast.off ?? ""} onDrop={() => toggle("fast")}>
          {`${fast.price ?? "расход выше обычного"}, следующий ход — как прежде`}
        </Mark>
      )}
    </AnimatePresence>
  );
}

function Mark({ icon, label, name, sending, why, onDrop, children }: { icon: ReactNode; label: string; name: string; sending: string; why: string; onDrop: () => void; children: ReactNode }) {
  const no = !sending && why;
  return (
    <motion.div className="attached-row" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={{ duration: 0.16, ease }}>
      <span className={`chip ${no ? "chip-amber" : "chip-lime"}`}>
        {sending ? <Loader2 size={11} className="spin" /> : icon}
        {label}
        {!sending && (
          <button type="button" className="chip-x" onClick={onDrop} aria-label={`Снять «${name}»`}>
            <X size={11} />
          </button>
        )}
      </span>
      <span className="faint" style={{ fontSize: "var(--t-12)" }} role="status">
        {sending || (no ? `сейчас нельзя: ${why}` : children)}
      </span>
    </motion.div>
  );
}
