// Запись и чтение файлов данных ядра: настройки, профили помощников, журналы запусков, учёт ресурсов, память и задачи. И проверка
// живого процесса: по номеру из такого файла видно, занят ли он.
import fs from "node:fs";
import path from "node:path";

/** Попыток чтения и замены: на Windows файл ненадолго держит антивирус или индексатор (EPERM, EBUSY, EACCES). */
const BUSY_TRIES = 4;
const BUSY_PAUSE_MS = 25;

export function whenFree<T>(fn: () => T): T {
  for (let i = 1; ; i++) {
    try {
      return fn();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= BUSY_TRIES || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, BUSY_PAUSE_MS * i);
    }
  }
}

/**
 * Атомарная запись: временный файл рядом (та же папка — тот же диск), сброс на диск, затем замена. Читатель видит
 * прежний файл или новый целиком, сбой посреди записи старый файл не портит. Ошибка уходит вызывающему, временный
 * файл убирается.
 */
export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeFileSync(fd, text);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    whenFree(() => fs.renameSync(tmp, file));
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // временный файл не убрался — остаётся рядом; вызывающему важнее исходная ошибка
    }
    throw e;
  }
}

/** Файл прочитан, но внутри не то: повтор чтения не поможет, в отличие от занятого файла. */
export class DamagedFile extends Error {}

/**
 * Прочитать JSON-файл данных. null — файла нет (первый запуск); битый (DamagedFile) или нечитаемый файл — исключение со
 * словами: отсутствие и повреждение различаются, иначе следующая запись затёрла бы повреждённый файл пустым состоянием.
 * BOM в начале — не повреждение: его ставят Блокнот и PowerShell при ручной правке.
 */
export function readJson(file: string): unknown {
  let text: string;
  try {
    text = whenFree(() => fs.readFileSync(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new Error(`${path.basename(file)} не читается (${(e as NodeJS.ErrnoException).code ?? (e as Error).name})`);
  }
  try {
    return JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    throw new DamagedFile(`${path.basename(file)} повреждён: это не JSON`);
  }
}

/**
 * Копия испорченного файла рядом, прежде чем ядро запишет поверх: «settings.broken-2026-12-23-201500.json». В имени —
 * время правки файла, поэтому перезапуски с тем же файлом новых копий не плодят. Возвращает имя копии; не скопировалось —
 * исключение.
 */
export function keepBroken(file: string): string {
  const { dir, name, ext } = path.parse(file);
  const at = new Date(fs.statSync(file).mtimeMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}-${pad(at.getHours())}${pad(at.getMinutes())}${pad(at.getSeconds())}`;
  const copy = `${name}.broken-${stamp}${ext}`;
  if (!fs.existsSync(path.join(dir, copy))) whenFree(() => fs.copyFileSync(file, path.join(dir, copy)));
  return copy;
}

/** Жив ли процесс: сигнал 0 ничего не шлёт, только проверяет. EPERM — процесс есть, но чужой. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
