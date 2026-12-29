// Новая сборка панели ждёт рядом с прежней (npm run build:next → web/dist-next): ядро отдаёт web/dist с диска, и панель
// новее работающего ядра с ним не сошлась бы. Место прежней она занимает при старте нового ядра, прежняя остаётся в
// web/dist-prev для отката.
import fs from "node:fs";
import path from "node:path";

/** Только что записанные файлы антивирус держит доли секунды: переименование повторяется. */
export function move(from: string, to: string) {
  for (let n = 0; ; n++) {
    try {
      return fs.renameSync(from, to);
    } catch (e) {
      if (n >= 10) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
  }
}

/** Поставить ждущую сборку на место; ответ — почему не вышло, словами для владельца. Без ждущей сборки ничего не делает. */
export function takeNextPanel(dist: string): string | null {
  const next = `${dist}-next`, prev = `${dist}-prev`;
  if (!fs.existsSync(path.join(next, "index.html"))) return null;
  try {
    const had = fs.existsSync(dist);
    if (had) {
      fs.rmSync(prev, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      move(dist, prev);
    }
    try {
      move(next, dist);
    } catch (e) {
      if (had) move(prev, dist);
      throw e;
    }
    return null;
  } catch (e) {
    return `Новая панель не встала на место прежней (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): на экране прежняя, часть её может не работать. Закрой программы, открывшие папку ${dist}, и перезапусти Jarvis`;
  }
}
