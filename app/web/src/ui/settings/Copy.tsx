// Команда, которую человек выполняет сам: текст виден целиком, кнопка кладёт его в буфер обмена. Ссылка вместо команды
// (программа ставится со страницы) открывается.
import { ArrowUpRight, Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";

export function Command({ text, what }: { text: string; what: string }) {
  const [state, setState] = useState<"idle" | "ok" | "bad">("idle");
  const timer = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  if (/^https?:\/\/\S+$/.test(text))
    return (
      <a className="btn btn-sm" href={text} target="_blank" rel="noopener noreferrer">
        {what} <ArrowUpRight size={12} />
      </a>
    );
  // «claude, затем /login» — указание словами: целиком в терминал его не вставишь, поэтому кнопки у него нет
  if (/[а-яё]/i.test(text)) return <b>{text}</b>;
  const copy = async () => {
    // Вне https и localhost буфера у страницы нет — команда на экране, её можно выделить
    const ok = await Promise.resolve(navigator.clipboard?.writeText(text)).then(() => !!navigator.clipboard, () => false);
    setState(ok ? "ok" : "bad");
    clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState("idle"), 2600);
  };
  return (
    <span className="set-cmd">
      <code>{text}</code>
      <button type="button" className="btn btn-sm" onClick={() => void copy()} aria-label={`Скопировать команду: ${what}`}>
        {state === "ok" ? <Check size={12} /> : <Copy size={12} />}
        {state === "ok" ? "Скопировано" : "Скопировать"}
      </button>
      <span className="sr-only" aria-live="polite">
        {state === "ok" ? "Команда скопирована" : ""}
      </span>
      {state === "bad" && (
        <span className="amber" role="status">
          Браузер не дал скопировать: выдели команду вручную
        </span>
      )}
    </span>
  );
}
