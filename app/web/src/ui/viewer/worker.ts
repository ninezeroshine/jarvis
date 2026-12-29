// Чужой файл разбирается в отдельном потоке: окно не замирает, а ненужный или зависший разбор снимается вместе с потоком.
import { TOO_BIG } from "./limits.ts";

const LIMIT = 60e3;
type Answer<T> = { ok: T } | { error: string };

/** Спросить поток один раз и закрыть его. stop — окно закрыли или перелистнули: поток снимается, ответа никто не ждёт. */
export function askWorker<T>(w: Worker, question: unknown, stop: AbortSignal): Promise<T> {
  let late: ReturnType<typeof setTimeout>;
  const end = () => {
    clearTimeout(late);
    stop.removeEventListener("abort", end);
    w.terminate();
  };
  return new Promise<T>((resolve, reject) => {
    if (stop.aborted) return end();
    stop.addEventListener("abort", end);
    late = setTimeout(() => reject(new Error("Файл разбирается слишком долго.")), LIMIT);
    w.onmessage = ({ data }: MessageEvent<Answer<T>>) => ("ok" in data ? resolve(data.ok) : reject(new Error(data.error)));
    w.onerror = (e) => (e.preventDefault(), reject(new Error("Файлу не хватило памяти, или он повреждён.")));
    w.postMessage(question);
  }).finally(end);
}

/** Причина словами: свои ошибки по-русски, остальное сказала библиотека, и владельцу её слова не помогут. */
export const said = (e: unknown) => (/[а-яё]/i.test((e as Error)?.message) ? (e as Error).message : "Файл повреждён или записан не по правилам.");
/** Слова карточки вместо вида: у раздутого файла причина говорит сама за себя, остальным нужно начало фразы. */
export const instead = (what: string, why: string) => (why === TOO_BIG ? why : `${what} ${why}`);

/** Сторона потока: ответить на вопрос; ошибка разбора — словами. */
export function answer<Q, T>(work: (q: Q) => Promise<{ ok: T; move?: Transferable[] }>): void {
  self.onmessage = ({ data }: MessageEvent<Q>) =>
    void work(data).then(
      ({ ok, move }) => self.postMessage({ ok }, { transfer: move ?? [] }),
      (e: unknown) => self.postMessage({ error: said(e) }),
    );
}
