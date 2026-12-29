import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { paths } from "./paths.ts";

export const commandTemp = new AsyncLocalStorage<string>();
export const receipts = path.join(paths.data, "temp-runs");
export const tempRoot = os.tmpdir();

export function identity(dir: string) {
  const s = fs.lstatSync(dir, { bigint: true });
  if (!s.isDirectory() || !s.ino || path.relative(dir, fs.realpathSync.native(dir))) throw Error("unsafe root");
  return [s.dev, s.ino, s.birthtimeNs].join("-");
}

/** Папки, которые уборка удаляет прямо сейчас: запуск, продолженный в этот миг, получает новую. */
export const sweeping = new Set<string>();

// Одна папка на запуск: продолжение через час или через неделю видит свои черновики по прежнему пути. Свидетельство
// создания лежит вне Temp, в данных ядра. Папка без верного свидетельства — чужая, запуск берёт другое имя.
// Если диск недоступен, программа по-прежнему может стартовать с обычным окружением.
export function makeTemp(id: string, createdAt: number, root = tempRoot, ledger = receipts): string | undefined {
  if (process.platform !== "win32") return;
  try {
    identity(root);
    fs.mkdirSync(ledger, { recursive: true });
    identity(ledger);
    for (const name of ["jv-" + id, "jv-" + id + "-" + randomUUID().slice(0, 8)]) {
      const dir = path.join(root, name);
      const receipt = path.join(ledger, name);
      if (sweeping.has(name)) continue;
      if (fs.existsSync(dir)) {
        try {
          const r = JSON.parse(fs.readFileSync(receipt, "utf8"));
          if (r.id === id && r.createdAt === createdAt && r.key === identity(dir)) {
            if (r.left) fs.writeFileSync(receipt, JSON.stringify({ id, createdAt, key: r.key }));
            return dir;
          }
        } catch {
          // свидетельства нет или оно битое: папка не наша
        }
        continue;
      }
      fs.mkdirSync(dir);
      fs.writeFileSync(receipt, JSON.stringify({ id, createdAt, key: identity(dir) }));
      return dir;
    }
  } catch {
    // ниже — обычное окружение
  }
  return;
}

// Другим движкам из окружения Claude передаём только путь.
export const tempEnv = (dir?: string): Record<string, string> =>
  dir ? { TEMP: dir, TMP: dir, TMPDIR: dir } : {};
