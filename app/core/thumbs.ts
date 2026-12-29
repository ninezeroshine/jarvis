// Миниатюры картинок и первых страниц PDF: лёгкая копия для карточки в разговоре, чтобы телефон не качал оригинал.
// Лежат в данных ядра под потолком, самые старые уходят первыми. Право на файл проверяет маршрут — до обращения сюда.
import { fork, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { DRAW_ENV, pdfCover } from "./pdf-pages.ts";

const CHILD = path.join(import.meta.dirname, "thumb-child.mjs");
const LIMITS = { bytes: 200 * 1024 * 1024, drawMs: 15e3, idleMs: 60e3 };

/** Ключ файла с диска: меняется вместе с файлом. */
export const diskKey = (f: { path: string; mtime: number; size: number }) => `${f.path}|${f.mtime}|${f.size}`;

export class Thumbs {
  private readonly dir: string;
  private readonly max: number;
  /** Что лежит на диске, от старых к новым; null — папку ещё не читали. */
  private stored: Map<string, number> | null = null;
  private readonly making = new Map<string, Promise<Buffer | null>>();
  /** Не нарисовались: второй раз до перезапуска не пробуются. */
  private readonly failed = new Set<string>();
  private line: Promise<unknown> = Promise.resolve();
  private child: ChildProcess | null = null;
  private idle: NodeJS.Timeout | undefined;

  constructor(dir: string, max = LIMITS.bytes) {
    this.dir = dir;
    this.max = max;
  }

  private file(key: string) {
    return path.join(this.dir, createHash("sha256").update(key).digest("hex").slice(0, 32));
  }

  /** Готовая миниатюра; нет — null. Живёт и после удаления самого файла, пока её не вытеснят новые. */
  kept(key: string): Promise<Buffer | null> {
    return fsp.readFile(this.file(key)).catch(() => null);
  }

  /** Миниатюра файла; null — не рисуется. Рисуются по одной: лента просит их пачкой. */
  async get(key: string, file: string, kind: "image" | "pdf"): Promise<Buffer | null> {
    const ready = await this.kept(key);
    if (ready || this.failed.has(key)) return ready;
    let made = this.making.get(key);
    if (!made) {
      made = this.line.then(() => this.make(key, file, kind)).catch(() => null);
      this.line = made;
      this.making.set(key, made);
      void made.then((b) => {
        this.making.delete(key);
        if (!b) this.failed.add(key);
      });
    }
    return made;
  }

  /** Файл удалён владельцем или по сроку: его миниатюры не остаётся. */
  forget(key: string): void {
    this.stored?.delete(path.basename(this.file(key)));
    fs.rmSync(this.file(key), { force: true });
  }

  private async make(key: string, file: string, kind: "image" | "pdf"): Promise<Buffer | null> {
    await fsp.mkdir(this.dir, { recursive: true });
    const out = this.file(key);
    if (kind === "pdf") {
      const png = await pdfCover(file, key);
      if (!png) return null;
      await fsp.writeFile(out, png);
    } else if (!(await this.draw(file, out))) return null;
    const image = await fsp.readFile(out);
    this.keep(path.basename(out), image.length);
    return image;
  }

  private draw(file: string, out: string): Promise<boolean> {
    clearTimeout(this.idle);
    const child = (this.child ??= this.start());
    return new Promise((resolve) => {
      const end = (ok: boolean) => {
        clearTimeout(late);
        child.off("message", said).off("exit", gone).off("error", gone);
        this.idle = setTimeout(() => this.stop(), LIMITS.idleMs);
        this.idle.unref();
        resolve(ok);
      };
      const said = (m: unknown) => end((m as { ok?: unknown } | null)?.ok === true);
      const gone = () => (this.stop(), end(false));
      const late = setTimeout(gone, LIMITS.drawMs);
      child.on("message", said).on("exit", gone).on("error", gone);
      child.send({ file, out }, (e) => e && gone());
    });
  }

  private start(): ChildProcess {
    const child = fork(CHILD, [], { stdio: ["ignore", "ignore", "ignore", "ipc"], env: DRAW_ENV, execArgv: [], windowsHide: true });
    // Ожидающий процесс не держит ядро при выключении; ошибку запуска слышит draw, а без слушателя она уронила бы ядро
    child.on("error", () => undefined).unref();
    child.channel?.unref();
    return child;
  }

  /** Отпустить процесс миниатюр: простой, зависание, выключение ядра. */
  stop(): void {
    clearTimeout(this.idle);
    this.child?.kill();
    this.child = null;
  }

  private keep(name: string, bytes: number) {
    if (!this.stored) {
      const found = fs.readdirSync(this.dir).flatMap((n) => {
        const st = fs.statSync(path.join(this.dir, n), { throwIfNoEntry: false });
        return st?.isFile() ? [[n, st.size, st.mtimeMs] as const] : [];
      });
      this.stored = new Map(found.sort((a, b) => a[2] - b[2]).map(([n, size]) => [n, size]));
    }
    this.stored.delete(name);
    this.stored.set(name, bytes);
    let total = [...this.stored.values()].reduce((s, n) => s + n, 0);
    for (const [n, size] of this.stored) {
      if (total <= this.max) break;
      fs.rmSync(path.join(this.dir, n), { force: true });
      this.stored.delete(n);
      total -= size;
    }
  }
}
