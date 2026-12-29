// Общие куски просмотрщика: загрузка с повтором, «не вышло» словами и карточка файла, который показать нечем.
import { Download, FolderOpen, RotateCw, Share2 } from "lucide-react";
import { useEffect, useState } from "react";
import { sizeText } from "../../lib/attachments.ts";
import { FileError, type Shown } from "../../lib/files.ts";
import { share, shareable } from "../../lib/share.ts";

/**
 * Содержимое появилось — клавиши сразу его: стрелки листают, пробел запускает видео. Кнопки остаются по Tab, а та, которой
 * листают, держит фокус.
 */
export const focusOn = (el: HTMLElement | null) => {
  if (!document.activeElement?.closest("[data-flips]")) el?.focus({ preventScroll: true });
};

interface Load<T> {
  data?: T;
  error?: FileError;
  pct?: number;
}
/**
 * Загрузка с повтором: значение, ошибка ядра или ожидание с процентом, если его называют. stop срабатывает, когда файл закрыли
 * или перелистнули: загрузка и поток разбора на этом кончаются.
 */
export function useLoad<T>(load: (onPct: (pct: number) => void, stop: AbortSignal) => Promise<T>, deps: readonly unknown[]): Load<T> & { retry: () => void } {
  const [{ of, ...state }, setState] = useState<Load<T> & { of?: readonly unknown[] }>({});
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const gone = new AbortController(), { signal } = gone;
    const say = (next: Load<T>) => !signal.aborted && setState({ ...next, of: deps });
    say({});
    load((pct) => !signal.aborted && setState((s) => (s.pct === pct ? s : { pct, of: deps })), signal).then(
      (data) => say({ data }),
      (e: unknown) => say({ error: e instanceof FileError ? e : new FileError((e as Error).message, "down") }),
    );
    return () => gone.abort();
  }, [...deps, attempt]); // eslint-disable-line react-hooks/exhaustive-deps
  // Спрашивают уже о другом файле: прежний ответ не его
  const mine = of?.length === deps.length && of.every((d, i) => Object.is(d, deps[i]));
  return { ...(mine ? state : {}), retry: () => setAttempt((n) => n + 1) };
}

export const Wait = ({ pct }: { pct?: number }) => (
  <div className="fv-miss faint" role="status">
    {pct === undefined ? "Загружаю…" : pct < 99 ? `Загружаю · ${pct} %` : "Открываю…"}
  </div>
);

const MISS = { gone: "Файла уже нет", closed: "Панель этот файл не открывает", down: "Файл не загрузился" };
export function Miss({ error, retry }: { error: FileError; retry: () => void }) {
  return (
    <div className="fv-miss" role="alert">
      <b>{MISS[error.why]}</b>
      <span>{error.message}</span>
      {error.why !== "closed" && (
        <button type="button" className="btn btn-sm" onClick={retry}>
          <RotateCw /> Проверить ещё раз
        </button>
      )}
    </div>
  );
}

export const ShareButton = ({ f, className = "" }: { f: Shown; className?: string }) => (
  <button type="button" className={`btn btn-sm ${className}`} onClick={() => void share(f)}>
    <Share2 /> Поделиться
  </button>
);

/** Показать нечем: что это за файл и куда с ним идти. */
export function Card({ f, why, reveal }: { f: Shown; why: string; reveal?: () => void }) {
  return (
    <div className="fv-miss">
      <b>{f.name}</b>
      <span>{why}</span>
      <span className="faint">{sizeText(f.size)}</span>
      <div className="fv-ways">
        {reveal && (
          <button type="button" className="btn btn-sm" onClick={reveal}>
            <FolderOpen /> Открыть в Проводнике
          </button>
        )}
        <a className="btn btn-sm" href={f.download} download={f.name}>
          <Download /> Скачать
        </a>
        {shareable(f) && <ShareButton f={f} />}
      </div>
    </div>
  );
}
