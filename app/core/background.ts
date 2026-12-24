// Фоновая работа ядра: таймеры и наблюдатели за папками. В одном процессе живут все запуски владельца, поэтому сбой
// одного тика — строка в журнале, а не необработанный отказ, который завершил бы ядро вместе с ними.
import fs from "node:fs";
import path from "node:path";

/** Что задача сказала в журнал в прошлый раз: повтор той же ошибки каждые две секунды журнал не засоряет. */
const said = new Map<string, string>();

/** Выполнить фоновую задачу: ошибка — в журнал, вызывающему не уходит. */
export async function quietly(name: string, fn: () => unknown): Promise<void> {
  try {
    await fn();
    said.delete(name);
  } catch (e) {
    const text = (e as Error)?.message ?? String(e);
    if (said.get(name) !== text) console.error(`[${name}]`, text);
    said.set(name, text);
  }
}

/** Задача по таймеру. Тик, который идёт дольше промежутка, следующий на себя не накладывает. */
export function every(ms: number, name: string, fn: () => unknown): NodeJS.Timeout {
  let running = false;
  return setInterval(async () => {
    if (running) return;
    running = true;
    await quietly(name, fn);
    running = false;
  }, ms).unref();
}

/**
 * Наблюдение за папкой, которой может ещё не быть. Возвращает «проверить»: вызванная снова, она включает наблюдение, когда
 * папка появилась, и закрывает прежнее, когда пропала. onEvent получает путь внутри папки (null — система его не назвала).
 */
export function keepWatch(name: string, dir: string, recursive: boolean, onEvent: (file: string | null) => void): () => void {
  let on: fs.FSWatcher | null = null;
  const drop = () => {
    on?.close();
    on = null;
  };
  return () => {
    const there = fs.existsSync(dir);
    if (on && !there) drop();
    if (on || !there) return;
    void quietly(name, () => {
      on = fs.watch(dir, { recursive }, (_ev, file) => {
        // У удалённой папки Windows сыплет событиями без остановки (десятки тысяч в секунду), и вместо имени файла в них
        // полный путь самой папки
        if (file && path.isAbsolute(file)) drop();
        else onEvent(file);
      });
      on.on("error", drop);
    });
  };
}
