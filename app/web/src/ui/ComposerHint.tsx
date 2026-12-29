// Подпись под полем ввода. В покое — подсказка экрана; когда отправке что-то мешает — причина; во время диктовки —
// что нажать, что мешает записи и что делать с ошибкой.
import type { ReactNode } from "react";
import { AWAY } from "../lib/away.ts";
import { atDesk } from "../lib/phone.ts";
import { VOICE_MAX_SEC, VOICE_WARN_SEC, clock, type Dictation } from "../lib/voice.ts";
import { VOICE_KEY } from "./Dictation.tsx";

interface Line {
  tone: string;
  body: ReactNode;
}

/** Что диктовка говорит под полем; null — ей сказать нечего. */
function voiceLine(voice: Dictation): Line | null {
  const { phase, note } = voice;
  if (phase === "asking") return voice.waiting ? { tone: "amber", body: "Разреши доступ к микрофону в окне браузера" } : null;
  if (phase === "recording") {
    const left = VOICE_MAX_SEC - voice.seconds;
    if (left <= VOICE_WARN_SEC) return { tone: "amber", body: `Осталось ${clock(Math.max(0, left))} — потом запись остановится сама и уйдёт на распознавание` };
    if (voice.quiet) return { tone: "amber", body: "Микрофон молчит: проверь, что он не выключен" + atDesk(" и выбран в параметрах звука Windows") };
    return { tone: "faint", body: atDesk(`${VOICE_KEY} или Enter — готово · Esc — отмена`, "Говори: текст появится в поле, когда закончишь") };
  }
  if (phase === "transcribing") return { tone: "faint", body: atDesk("Esc — отменить распознавание", "Распознаю запись") };
  if (!note) return null;
  return {
    tone: note.tone,
    body: (
      <>
        <span>{note.text}</span>
        {note.keys && AWAY && <span>Ключ добавляют на домашнем компьютере.</span>}
        {note.keys && !AWAY && (
          // пока запись в памяти страницы, «Ключи» открываются рядом: уход со страницы её бы стёр
          <a className="voice-link" href="#/keys" {...(phase === "failed" ? { target: "_blank", rel: "noreferrer" } : {})}>
            Открыть «Ключи»
          </a>
        )}
        {note.restorable && (
          <button type="button" className="voice-link" onClick={voice.retry}>
            Распознать её
          </button>
        )}
        {phase === "idle" && (
          <button type="button" className="voice-link is-quiet" onClick={voice.dismiss}>
            Скрыть
          </button>
        )}
      </>
    ),
  };
}

interface Props {
  voice: Dictation;
  /** Над окном тащат файл: подпись зовёт отпустить его, диктовка молчит. */
  dragging: boolean;
  /** Что мешает отправке или что сделать с файлом над окном. */
  status: string | null;
  /** Подсказка экрана в спокойном состоянии. */
  hint?: ReactNode;
}

export function ComposerHint({ voice, dragging, status, hint }: Props) {
  const line = (dragging ? null : voiceLine(voice)) ?? (status || hint ? { tone: status && !dragging ? "amber" : "faint", body: status ?? hint } : null);
  if (!line) return null;
  return <div className={`composer-hint voice-hint ${line.tone}`}>{line.body}</div>;
}
