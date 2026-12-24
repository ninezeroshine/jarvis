// Строка над полем ввода: сохранённый разбор «От тебя» уйдёт вместе с этим сообщением ведущему одним ходом
// (ядро склеивает его на маршруте /api/leads/<id>/send). Клик — в разбор: там сохранённое поправить или отменить.
import { Bookmark } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useMemo } from "react";
import { href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { savedForLead, uniqueItems } from "../lib/review.ts";
import { ease } from "./primitives.tsx";

export function SavedReviewRow({ leadId }: { leadId: string }) {
  const tasks = useStore((s) => s.snap?.tasks);
  const leads = useStore((s) => s.snap?.leads);
  const n = useMemo(() => savedForLead(uniqueItems((tasks ?? []).filter((t) => !t.done && t.section === "Жду")), leadId, leads ?? []).length, [tasks, leads, leadId]);
  return (
    <AnimatePresence initial={false}>
      {n > 0 && (
        <motion.div className="attached-row" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={{ duration: 0.16, ease }}>
          <a className="chip" href={href.waiting()} data-tip="Поправить или отменить — в разборе «От тебя»">
            <Bookmark size={11} />
            Разбор «От тебя» · {n}
          </a>
          <span className="faint" style={{ fontSize: "var(--t-12)" }}>
            уйдёт с этим сообщением, одним ходом
          </span>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
