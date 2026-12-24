// Мини-ТЗ в ленте: что Джарвис собрал из ответов на опрос и с чем пошёл исполнитель. Клика не ждёт. У каждого решения —
// откуда оно: твои слова (с цитатой), твой выбор, додумал Джарвис. Твои ответы дословно — под раскрывашкой.
// Тот же блок стоит на карточке предложения запуска и первым в ленте исполнителя.
import { ArrowUpRight, ChevronDown, ScrollText } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useState } from "react";
import type { SpecData } from "../lib/types.ts";
import { CardShell } from "./cards.tsx";
import { ease } from "./primitives.tsx";

const LABEL = { said: "твои слова", chose: "твой выбор", assumed: "додумал Джарвис" } as const;
/** Сколько решений видно сразу: длинное ТЗ раскрывается кнопкой, чтобы не вытеснять ленту. */
const SHOWN = 6;

export function SpecCard({ it }: { it: SpecData & { runs?: string[] } }) {
  const own = it.decisions.filter((d) => d.source !== "assumed").length;
  const guessed = it.decisions.length - own;
  return (
    <CardShell
      tone="plain"
      icon={<ScrollText size={15} />}
      title={`Мини-ТЗ · ${it.title}`}
      meta={
        <>
          {it.project && <span className="chip">{it.project}</span>}
          <span className="faint" data-tip-below data-tip-end data-tip="Решений с твоих слов и выбора · сколько додумал Джарвис">
            {own} твоих · {guessed} додумал
          </span>
        </>
      }
    >
      <SpecBody it={it} />
      {!!it.runs?.length && (
        <div className="spec-runs">
          По этому ТЗ {it.runs.length > 1 ? `запущено ${it.runs.length}:` : "запущен"}
          {it.runs.map((id) => (
            <a key={id} className="link" href={`#/r/${id}`}>
              #{id} <ArrowUpRight size={12} />
            </a>
          ))}
        </div>
      )}
    </CardShell>
  );
}

/** Содержимое ТЗ без оболочки: цель, решения с пометками, границы, признак готовности, ответы владельца. */
export function SpecBody({ it }: { it: SpecData }) {
  const [all, setAll] = useState(false);
  const [answers, setAnswers] = useState(false);
  const list = all ? it.decisions : it.decisions.slice(0, SHOWN);
  const hidden = it.decisions.length - list.length;
  return (
    <div className="spec">
      <p className="spec-goal">{it.goal}</p>
      <ul className="spec-list">
        {list.map((d, i) => (
          <li key={i}>
            <span className="spec-text">
              {d.text}
              {d.quote && <span className="spec-quote">«{d.quote}»</span>}
            </span>
            <span className={`spec-src src-${d.source}`}>{LABEL[d.source]}</span>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <button type="button" className="btn btn-ghost spec-more" onClick={() => setAll(true)}>
          Ещё {hidden} {hidden === 1 ? "решение" : hidden < 5 ? "решения" : "решений"}
        </button>
      )}
      {!!it.out?.length && <Section title="Не делаем" lines={it.out} />}
      <Section title="Готово, когда" lines={it.done} />
      {!!it.open?.length && <Section title="Решит исполнитель по ходу" lines={it.open} />}
      <button type="button" className="dcard-closed sq-done-btn spec-answers-btn" onClick={() => setAnswers(!answers)} aria-expanded={answers}>
        Твои ответы дословно · {it.sheets.map((s) => `«${s.title}» ${s.answered} из ${s.count}`).join(", ")}
        <ChevronDown size={13} className={`sq-chev ${answers ? "is-open" : ""}`} />
      </button>
      <AnimatePresence initial={false}>
        {answers && (
          <motion.div className="sq-done-body" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }}>
            <pre className="spec-answers">{it.answers}</pre>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

function Section({ title, lines }: { title: string; lines: string[] }) {
  return (
    <div className="spec-sec">
      <span className="spec-h">{title}</span>
      <ul>
        {lines.map((x, i) => (
          <li key={i}>{x}</li>
        ))}
      </ul>
    </div>
  );
}
