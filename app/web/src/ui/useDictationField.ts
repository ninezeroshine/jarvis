// Связка диктовки с полем ввода: куда встанет распознанный текст, клавиши диктовки и Esc, возврат фокуса в поле
// и слова для экранного диктора. Запись и распознавание — lib/voice.ts, микрофон и панель записи — Dictation.tsx.
import { useEffect, useRef, type KeyboardEvent as FieldKeyEvent, type RefObject } from "react";
import { insertAt } from "../lib/insert.ts";
import { atDesk } from "../lib/phone.ts";
import { useDictation, type Dictation } from "../lib/voice.ts";
import { VOICE_KEY, isVoiceKey } from "./Dictation.tsx";

interface Field {
  /** Просит ли поле микрофон. */
  enabled: boolean;
  area: RefObject<HTMLTextAreaElement | null>;
  text: string;
  setText: (text: string) => void;
  /** Сказать экранному диктору, что произошло. */
  say: (text: string) => void;
}

export interface DictationField {
  voice: Dictation;
  /** Микрофон показан: поле его просит, а браузер умеет записывать. */
  available: boolean;
  /** Панель записи открыта: идёт запись, распознавание или запись ждёт повтора после ошибки. */
  open: boolean;
  /** Над панелью записи остался набранный текст: панель раскрывается под ним, а не вместо строки. */
  tall: boolean;
  /** Диктовку в этом поле уже запускали: строка поля возвращается мягко, а не щелчком. */
  used: boolean;
  start(): void;
  /** Клавиша диктовки, нажатая внутри поля, пока запись не идёт. */
  onKeyDown(e: FieldKeyEvent): void;
}

export function useDictationField(field: Field): DictationField {
  /** Поле на последнем рендере: распознанный текст приходит позже рендера, в котором началась запись. */
  const latest = useRef(field);
  latest.current = field;
  /** Куда встанет распознанный текст: место курсора в момент нажатия микрофона. */
  const caret = useRef(0);
  const tall = useRef(false);
  const used = useRef(false);

  const voice = useDictation((spoken) => {
    const { area, text, setText, say } = latest.current;
    const r = insertAt(text, caret.current, spoken);
    setText(r.value);
    say("Продиктованный текст вставлен в поле");
    requestAnimationFrame(() => {
      const el = area.current;
      el?.focus();
      el?.setSelectionRange(r.caret, r.caret);
    });
  });
  const available = field.enabled && voice.supported;
  const open = voice.phase === "recording" || voice.phase === "transcribing" || voice.phase === "failed";

  const start = () => {
    if (voice.phase !== "idle") return;
    caret.current = field.area.current?.selectionEnd ?? field.text.length;
    tall.current = !!field.text;
    used.current = true;
    voice.start();
  };

  // Пока идёт диктовка, Esc и клавиша диктовки принадлежат ей, где бы ни стоял фокус: перехват раньше остальных
  // слушателей, иначе Esc закрыл бы боковую панель или окно новой сессии вместе с записью.
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  const idle = voice.phase === "idle";
  useEffect(() => {
    if (idle) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" && !isVoiceKey(e)) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat) return;
      const v = voiceRef.current;
      if (e.key === "Escape") v.cancel();
      else if (v.phase === "recording") v.finish();
      else if (v.phase === "failed") v.retry();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [idle]);

  // Панель записи закрылась — фокус возвращается в поле (после вставки текста курсор ставит сама вставка)
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) latest.current.area.current?.focus();
    wasOpen.current = open;
  }, [open]);

  useEffect(() => {
    if (voice.phase === "recording") latest.current.say(`Идёт запись.${atDesk(` ${VOICE_KEY} или Enter — готово, Escape — отмена`)}`);
    else if (voice.phase === "transcribing") latest.current.say("Распознаю запись");
  }, [voice.phase]);
  useEffect(() => {
    if (voice.note) latest.current.say(voice.note.text);
  }, [voice.note]);

  return {
    voice,
    available,
    open,
    tall: tall.current,
    used: used.current,
    start,
    onKeyDown: (e) => {
      if (!available || !idle || !isVoiceKey(e)) return;
      e.preventDefault();
      start();
    },
  };
}
