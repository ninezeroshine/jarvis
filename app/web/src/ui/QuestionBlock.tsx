// Один вопрос листа опроса: текст, строка «зачем», варианты целиком кликабельные, метка «рекомендую» с причиной,
// своё поле с диктовкой и «Реши сам». Состояние ответа — черновик листа (lib/survey.ts), здесь только вид и клики.
import { Check, Square, SquareCheck } from "lucide-react";
import type { SurveyQuestion } from "../lib/types.ts";
import { SURVEY_OWN, isAnswered, setOwn, toggleDelegate, togglePick, type SurveyDraft } from "../lib/survey.ts";
import { VoiceField } from "./VoiceField.tsx";

interface Props {
  n: number;
  q: SurveyQuestion;
  draft: SurveyDraft;
  onChange: (next: (d: SurveyDraft) => SurveyDraft) => void;
  disabled?: boolean;
  onSubmitKey?: () => void;
  /** Кто решит вопрос, оставленный ему кнопкой «Реши сам»: «агент» — исполнитель, иначе имя ведущего (Джарвис или помощник). */
  asker?: string;
  /** Кнопка «Реши сам»; у вариантов пункта «Жду» её нет: там спрашивают, что вышло, а не что решить. */
  delegate?: boolean;
  /** Подпись своего поля, если вопрос стоит не на листе опроса. */
  label?: string;
}

export function QuestionBlock({ n, q, draft, onChange, disabled, onSubmitKey, asker = "Джарвис", delegate = true, label }: Props) {
  const picked = draft.picked[q.id] ?? [];
  const delegated = !!draft.delegated[q.id];
  const done = isAnswered(q, draft);
  const head = `sq-${q.id}`;
  return (
    <section className={`sq ${done ? "is-done" : ""}`} aria-labelledby={head}>
      <div className="sq-head">
        <span className={`sq-n num ${done ? "is-done" : ""}`} aria-hidden>
          {done ? <Check size={12} /> : n}
        </span>
        <div className="sq-body">
          <p className="sq-text" id={head}>
            <span className="sr-only">Вопрос {n}{done ? ", отвечен" : ""}. </span>
            {q.text}
          </p>
          {q.why && <p className="sq-why">{q.why}</p>}
        </div>
      </div>
      {q.options.length > 0 && (
        <div className={`ask-options sq-options ${delegated ? "is-dim" : ""}`} role="group" aria-label={q.kind === "multi" ? "Варианты, можно несколько" : "Варианты, один"}>
          {q.kind === "multi" && <span className="sq-many faint">можно несколько</span>}
          {q.options.map((o) => {
            const sel = picked.includes(o.id);
            const rec = q.recommended === o.id;
            return (
              <button key={o.id} type="button" className={`ask-opt ${sel ? "is-picked" : ""}`} aria-pressed={sel} disabled={disabled} onClick={() => onChange((d) => togglePick(q, d, o.id))}>
                <span className="ask-opt-label">
                  {q.kind === "multi" && (sel ? <SquareCheck size={14} className="lime" /> : <Square size={14} className="faint" />)}
                  {o.label}
                  {rec && <span className="chip chip-lime">рекомендую</span>}
                </span>
                {o.detail && <span className="ask-opt-desc">{o.detail}</span>}
                {rec && q.recommendedWhy && <span className="ask-opt-desc sq-rec-why">{q.recommendedWhy}</span>}
              </button>
            );
          })}
        </div>
      )}
      <div className="sq-own">
        <VoiceField
          value={draft.own[q.id] ?? ""}
          onChange={(t) => onChange((d) => setOwn(q, d, t))}
          max={SURVEY_OWN}
          placeholder={q.options.length ? "Свой вариант или уточнение…" : "Ответ своими словами…"}
          label={label ?? `Свой ответ на вопрос ${n}`}
          disabled={disabled}
          onSubmitKey={onSubmitKey}
        />
        {delegate && <button
          type="button"
          className={`sq-delegate ${delegated ? "is-on" : ""}`}
          aria-pressed={delegated}
          disabled={disabled}
          onClick={() => onChange((d) => toggleDelegate(q, d))}
          data-tip-end
          data-tip={
            asker !== "агент"
              ? delegated ? `${asker} решит этот вопрос сам. Нажми, чтобы ответить самому` : `Оставить этот вопрос: ${asker} решит сам и пометит в ТЗ`
              : delegated ? "Агент решит этот вопрос сам. Нажми, чтобы ответить самому" : "Оставить этот вопрос агенту: он решит сам и назовёт решение в отчёте"
          }
        >
          {delegated && <Check size={12} />} Реши сам
        </button>}
      </div>
    </section>
  );
}
