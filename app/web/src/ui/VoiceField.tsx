// Растущее поле с диктовкой: свой ответ на вопрос листа опроса и дополнение в конце листа. Микрофон у каждого поля,
// запись одна на панель (holder в lib/voice.ts): второе поле скажет, что диктовка идёт в другом. Распознанный текст
// встаёт в место курсора. Alt+M в поле — начать, Alt+M или Enter — готово, Esc — отмена, как в поле ввода.
import { AnimatePresence } from "motion/react";
import { useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { MicButton, VoiceBar } from "./Dictation.tsx";
import { ComposerHint } from "./ComposerHint.tsx";
import { useDictationField } from "./useDictationField.ts";

/** Поле растёт до восьми строк, дальше прокрутка. */
const MAX_LINES = 8;

interface Props {
  value: string;
  onChange: (text: string) => void;
  max: number;
  placeholder: string;
  label: string;
  disabled?: boolean;
  /** Ctrl+Enter в поле: отправить лист. */
  onSubmitKey?: () => void;
}

export function VoiceField({ value, onChange, max, placeholder, label, disabled, onSubmitKey }: Props) {
  const area = useRef<HTMLTextAreaElement>(null);
  const [said, setSaid] = useState("");
  const dictation = useDictationField({ enabled: !disabled, area, text: value, setText: (t) => onChange(t.slice(0, max)), say: setSaid });
  const { voice } = dictation;

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const css = getComputedStyle(el);
    const line = parseFloat(css.lineHeight) || 20;
    const border = el.offsetHeight - el.clientHeight;
    const pad = parseFloat(css.paddingTop) + parseFloat(css.paddingBottom);
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight + border, line * MAX_LINES + pad + border)}px`;
  }, [value]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    dictation.onKeyDown(e);
    if (e.defaultPrevented) return;
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && onSubmitKey) {
      e.preventDefault();
      onSubmitKey();
    }
  };
  // Счётчик — только у края предела: раньше он отвлекает
  const near = value.length >= max * 0.8;

  return (
    <div className={`vfield ${dictation.open ? "is-voice" : ""}`}>
      <div className="vfield-row">
        <textarea
          ref={area}
          rows={1}
          value={value}
          maxLength={max}
          placeholder={placeholder}
          aria-label={label}
          disabled={disabled}
          readOnly={dictation.open}
          onChange={(e) => {
            if (voice.note) voice.dismiss();
            onChange(e.target.value);
          }}
          onKeyDown={onKey}
        />
        {dictation.available && !dictation.open && <MicButton voice={voice} onStart={dictation.start} />}
      </div>
      <AnimatePresence initial={false}>{dictation.open && <VoiceBar key="voice" voice={voice} tall />}</AnimatePresence>
      <ComposerHint voice={voice} dragging={false} status={null} hint={near ? <span className={value.length >= max ? "amber" : ""}>{value.length} из {max} знаков</span> : undefined} />
      <span className="sr-only" aria-live="polite">
        {said}
      </span>
    </div>
  );
}
