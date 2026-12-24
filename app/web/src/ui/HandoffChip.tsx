// Строка над полем ввода ведущего, два состояния (core/handoff.ts), время — от ядра, панель только сравнивает с часами.
// 1. Условие автопересменки выполнено (LeadView.handoffAt): следующее сообщение начнёт новый разговор с переносом,
//    владелец может один раз остаться в старом.
// 2. Разговор тяжёлый, а кэш ещё тёплый (LeadView.heavyUntil): спокойная подсказка, что пересменка сейчас дешёвая, и
//    кнопка пересменки. Без автоматики: пересменка — только по клику, ядро модель само не зовёт.
import { RefreshCw } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { handoffLead, stayLead, useLead } from "../lib/leads.ts";
import { useNow, ease } from "./primitives.tsx";

const pause = (ms: number) => {
  const min = Math.round(ms / 60e3);
  return min < 60 ? `${min} мин` : min % 60 ? `${Math.floor(min / 60)} ч ${min % 60} мин` : `${Math.floor(min / 60)} ч`;
};

export function HandoffChip({ leadId }: { leadId: string }) {
  const lead = useLead(leadId);
  const now = useNow(30_000);
  const at = lead?.handoffAt ?? null;
  const show = at !== null && now >= at;
  const heavy = !show && lead?.heavyUntil != null && now < lead.heavyUntil && lead.state !== "working";
  const k = Math.round((lead?.ctx ?? 0) / 1000);
  // handoffAt — момент, когда пауза перевалила за 55 минут: сама пауза на 55 минут длиннее
  const text = show ? `Пауза ${pause(now - at + 55 * 60e3)} · ${k} тыс. токенов — начнётся новый разговор с переносом` : "";
  return (
    <AnimatePresence initial={false}>
      {show && (
        <motion.div key="auto" className="attached-row" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={{ duration: 0.16, ease }}>
          <span className="chip" data-tip="Старый разговор не будится: перечитывать его заново — самый дорогой ход. Последние реплики, исполнители, мини-ТЗ и «Жду» перенесутся.">
            <RefreshCw size={11} />
            {text}
          </span>
          <button type="button" className="btn btn-sm" onClick={() => void stayLead(leadId)} data-tip={`Дорогой ход: весь разговор, ${k} тыс. токенов, запишется заново`}>
            Остаться в старом
          </button>
        </motion.div>
      )}
      {heavy && (
        <motion.div key="heavy" className="attached-row" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={{ duration: 0.16, ease }}>
          <span
            className="chip"
            data-tip={`Разговор уже ${k} тыс. токенов. Пока кэш тёплый (до ${pause(lead!.heavyUntil! - now)}), пересменка стоит около доллара: ход записи в файлы и новый разговор с переносом. После часа тишины первый же ход перечитает весь разговор заново.`}
          >
            <RefreshCw size={11} />
            Разговор тяжёлый · {k} тыс. токенов — пересменка сейчас дешёвая
          </span>
          <button type="button" className="btn btn-sm" onClick={() => void handoffLead(leadId)} data-tip="Ведущий запишет важное в память и нить, разговор продолжится в новом">
            Пересменка
          </button>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
