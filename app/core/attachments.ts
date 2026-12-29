// Вложения владельца: приём файла потоком, определение класса по содержимому, хранение вне репозитория,
// сборка блоков для модели, постраничный текст, копия в папку проекта и уборка по сроку.
// Модели путей к этой папке не получают: файл уходит блоком в сообщении, инструментом Джарвиса или копией
// в <проект>/.jarvis-inbox. Правила перехвата (папка данных Jarvis закрыта) здесь не участвуют и не меняются.
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fail, failCode } from "./errors.ts";
import { writeAtomic } from "./files.ts";
import { RESERVED_NAME } from "./paths.ts";
import { maskVault } from "./redact.ts";
import { renderPdf, type Pages } from "./pdf-pages.ts";

const MB = 1024 * 1024;

/** Страницы PDF после перезапуска ядра ещё готовятся: единственный отказ по вложению, который проходит сам. */
export const PDF_PENDING = "Страницы PDF готовятся после перезапуска. Повтори отправку через несколько секунд.";

/** Все лимиты вложений — одна таблица. Основания — в PROJECT.md, раздел «Вложения». */
export const LIMITS = {
  /** Любой загружаемый файл. Большее владелец называет путём. */
  file: 50 * MB,
  /** Изображение после подготовки в браузере (API принимает до 10 МБ base64). */
  image: 5 * MB,
  /** Сторона изображения: предел API. До 2576 px картинку уменьшает браузер. */
  imageSide: 8000,
  pdf: 10 * MB,
  pdfPages: 100,
  /** Текст, который встраивается в сообщение целиком: на файл и на сообщение. */
  textInline: 100 * 1024,
  textInlineTotal: 300 * 1024,
  /** Текст, который читается постранично инструментом. */
  text: 5 * MB,
  page: 60 * 1024,
  perMessage: 10,
  /** Изображения и PDF в одном сообщении: base64 ×1,33 под лимит запроса Claude Code 32 МБ. */
  mediaPerMessage: 20 * MB,
  /** Столько медиа в разговоре с последнего сжатия — и лента советует пересменку. */
  mediaNote: 20 * MB,
  uploads: 4,
  quota: 2048 * MB,
  unsentMs: 24 * 3600e3,
  sentMs: 30 * 86400e3,
  /** Картинка, которую увидел агент (ответ инструмента): хранится неделю и уходит первой, когда папка заполнена. */
  seenMs: 7 * 86400e3,
  /** Столько картинок из одного ответа инструмента сохраняется; остальные лента называет числом. */
  seenPerResult: 6,
} as const;

export type AttachmentKind = "image" | "pdf" | "text" | "file";

export interface AttachmentMeta {
  id: string;
  name: string;
  kind: AttachmentKind;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  pages?: number;
  pdfIssue?: string;
  /** Кодировка исходного текстового файла; на диске текст уже в UTF-8. */
  encoding?: string;
  /** Сколько значений хранилища ключей заменено на [ключ] при приёме. */
  masked?: number;
  createdAt: number;
  runId?: string;
  sentAt?: number;
  /** Точные пути копий в папках проектов: удаляются вместе с файлом. */
  copies?: string[];
  /** Когда файл удалён по сроку или очисткой; описание остаётся для истории. */
  gone?: number;
  /**
   * Патч черновика правок от консультанта: id черновика (core/drafts.ts). Такой текст создало ядро, а не владелец;
   * исполнителю он уходит только по карточке владельца.
   */
  draft?: string;
  /**
   * Картинка из ответа инструмента (прочитанный файл, скриншот браузера, открытое вложение): её сохранило ядро
   * в момент события, чтобы лента показала, что видел агент. Срок хранения свой (LIMITS.seenMs), описание после него не остаётся.
   */
  seen?: boolean;
}

/** Ссылка на вложение в элементе ленты: байтов и путей нет. */
export interface FileRef {
  id: string;
  name: string;
  kind: AttachmentKind;
  mime: string;
  size: number;
  width?: number;
  height?: number;
  pages?: number;
}

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; source: { type: "base64"; media_type: string; data: string } }
  | { type: "document"; source: { type: "base64"; media_type: "application/pdf"; data: string } };

const ID_RE = /^[a-f0-9]{16}$/;
/** Ключ миниатюры вложения (core/thumbs.ts): байты под этим id не меняются. */
export const attachmentKey = (id: string) => `attachment|${id}`;
export const validId = (id: unknown): id is string => typeof id === "string" && ID_RE.test(id);

export function sizeText(n: number): string {
  if (n >= MB) return `${(n / MB).toFixed(n >= 10 * MB ? 0 : 1).replace(".", ",")} МБ`;
  return `${Math.max(1, Math.round(n / 1024))} КБ`;
}

/**
 * Имя файла для показа и для копии в проект: последний сегмент пути, без управляющих символов и знаков,
 * запрещённых в Windows, без зарезервированных имён, без точки и пробела в конце, до 120 знаков.
 */
export function safeName(raw: string): string {
  let n = String(raw ?? "").split(/[\\/]/).pop() ?? "";
  // eslint-disable-next-line no-control-regex
  n = n.replace(/\s+/g, " ").replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "").trim().replace(/[. ]+$/, "");
  if (!n || /^\.+$/.test(n)) n = "file";
  if (RESERVED_NAME.test(n)) n = `_${n}`;
  if (n.length > 120) {
    const ext = path.extname(n).slice(0, 12);
    n = n.slice(0, 120 - ext.length).replace(/[. ]+$/, "") + ext;
  }
  return n;
}

const IMAGE_MIME = ["image/png", "image/jpeg", "image/webp", "image/gif"] as const;
const TEXT_EXT = new Set(
  "txt md markdown csv tsv json jsonl yaml yml xml html htm svg log ini cfg conf toml sql js mjs cjs ts tsx jsx py rb go rs java kt c h cpp hpp cs php sh ps1 bat cmd css scss less vue svelte srt tex rst".split(" "),
);

type Sniff = { kind: "image"; mime: string } | { kind: "pdf" } | { kind: "file"; mime: string } | { reject: string } | null;

/** Класс файла по первым байтам. null — сигнатуры нет: дальше проверяется, текст ли это. */
export function sniff(h: Buffer): Sniff {
  const at = (s: string, off = 0) => h.length >= off + s.length && h.subarray(off, off + s.length).toString("latin1") === s;
  if (at("\x89PNG\r\n\x1a\n")) return { kind: "image", mime: "image/png" };
  if (h[0] === 0xff && h[1] === 0xd8 && h[2] === 0xff) return { kind: "image", mime: "image/jpeg" };
  if (at("GIF87a") || at("GIF89a")) return { kind: "image", mime: "image/gif" };
  if (at("RIFF") && at("WEBP", 8)) return { kind: "image", mime: "image/webp" };
  if (at("%PDF-")) return { kind: "pdf" };
  if (at("MZ") && h.subarray(0, 64).includes(0)) return { reject: "Это исполняемый файл — такие не принимаю." };
  if (at("PK\x03\x04") || at("PK\x05\x06")) return { kind: "file", mime: "application/zip" };
  if (at("7z\xbc\xaf\x27\x1c") || at("Rar!\x1a\x07") || (h[0] === 0x1f && h[1] === 0x8b)) return { kind: "file", mime: "application/octet-stream" };
  if (at("\xd0\xcf\x11\xe0")) return { kind: "file", mime: "application/octet-stream" };
  if (at("ftyp", 4)) {
    const brand = h.subarray(8, 12).toString("latin1");
    if (/^(hei[cxms]|hev[cx]|mif1|msf1)$/.test(brand)) return { reject: "Это HEIC: сохрани как JPEG или PNG и приложи снова." };
    if (/^avi[fs]$/.test(brand)) return { reject: "Это AVIF, а браузер его не перекодировал: сохрани как PNG или JPEG и приложи снова." };
    return { kind: "file", mime: brand.startsWith("M4A") ? "audio/mp4" : "video/mp4" };
  }
  if (at("II*\0") || at("MM\0*")) return { reject: "Это TIFF: сохрани как JPEG или PNG и приложи снова." };
  if (at("BM") && h.length >= 14 && h.subarray(6, 10).every((b) => b === 0)) return { reject: "Это BMP, а браузер его не перекодировал: сохрани как PNG и приложи снова." };
  if (at("\0\0\x01\0")) return { reject: "Это значок ICO: сохрани как PNG и приложи снова." };
  if (at("RIFF") && at("WAVE", 8)) return { kind: "file", mime: "audio/wav" };
  if (at("RIFF") && at("AVI ", 8)) return { kind: "file", mime: "video/x-msvideo" };
  if (at("ID3") || (h[0] === 0xff && [0xfb, 0xf3, 0xf2, 0xfa].includes(h[1] ?? 0))) return { kind: "file", mime: "audio/mpeg" };
  if (at("OggS")) return { kind: "file", mime: "audio/ogg" };
  if (at("fLaC")) return { kind: "file", mime: "audio/flac" };
  if (at("\x1a\x45\xdf\xa3")) return { kind: "file", mime: "video/webm" };
  return null;
}

/**
 * Текст из байтов: UTF-16 с BOM, UTF-8 (с BOM и без), а для текстовых расширений — windows-1251
 * (CSV из русского Excel). null — это не текст.
 */
export function decodeText(buf: Buffer, ext: string): { text: string; encoding: string } | null {
  if (buf[0] === 0xff && buf[1] === 0xfe) return { text: new TextDecoder("utf-16le").decode(buf.subarray(2)), encoding: "UTF-16 LE" };
  if (buf[0] === 0xfe && buf[1] === 0xff) {
    const b = Buffer.from(buf.subarray(2, 2 + ((buf.length - 2) & ~1)));
    b.swap16();
    return { text: new TextDecoder("utf-16le").decode(b), encoding: "UTF-16 BE" };
  }
  if (buf.includes(0)) return null;
  try {
    return { text: new TextDecoder("utf-8", { fatal: true }).decode(buf), encoding: "UTF-8" };
  } catch {
    // не UTF-8 — возможно, однобайтовая кириллица
  }
  if (!TEXT_EXT.has(ext)) return null;
  for (const b of buf) if (b < 9 || (b > 13 && b < 32 && b !== 27)) return null;
  return { text: new TextDecoder("windows-1251").decode(buf), encoding: "windows-1251" };
}

/** Размер изображения из заголовка файла. null — заголовок не разобран: файл повреждён или обрезан. */
export function imageSize(b: Buffer, mime: string): { width: number; height: number } | null {
  try {
    if (mime === "image/png") return b.subarray(12, 16).toString("latin1") === "IHDR" ? { width: b.readUInt32BE(16), height: b.readUInt32BE(20) } : null;
    if (mime === "image/gif") return { width: b.readUInt16LE(6), height: b.readUInt16LE(8) };
    if (mime === "image/webp") {
      const tag = b.subarray(12, 16).toString("latin1");
      if (tag === "VP8X") return { width: 1 + b.readUIntLE(24, 3), height: 1 + b.readUIntLE(27, 3) };
      if (tag === "VP8L" && b[20] === 0x2f) {
        const v = b.readUInt32LE(21);
        return { width: 1 + (v & 0x3fff), height: 1 + ((v >>> 14) & 0x3fff) };
      }
      if (tag === "VP8 " && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return { width: b.readUInt16LE(26) & 0x3fff, height: b.readUInt16LE(28) & 0x3fff };
      return null;
    }
    if (mime === "image/jpeg") {
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) {
          i++;
          continue;
        }
        const m = b[i + 1]!;
        if (m === 0xff) {
          i++;
          continue;
        }
        if (m === 0xd8 || m === 0x01 || m === 0x00 || (m >= 0xd0 && m <= 0xd7)) {
          i += 2;
          continue;
        }
        if (m === 0xda) return null;
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { width: b.readUInt16BE(i + 7), height: b.readUInt16BE(i + 5) };
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
  } catch {
    // заголовок короче ожидаемого
  }
  return null;
}

/**
 * Страницы и пароль PDF поиском по байтам.
 * ponytail: это не разбор PDF. Файл со сжатыми объектами (object streams) даёт ноль страниц — тогда счёта нет
 * и остаётся лимит размера. Понадобится точность — разбирать xref и /Count корня страниц.
 */
export function pdfFacts(buf: Buffer): { pages: number; encrypted: boolean } {
  const s = buf.toString("latin1");
  return { pages: (s.match(/\/Type\s*\/Page(?![a-zA-Z])/g) ?? []).length, encrypted: /\/Encrypt\b/.test(s) };
}

function kindText(m: AttachmentMeta | FileRef): string {
  if (m.kind === "image") return `изображение${m.width && m.height ? ` ${m.width}×${m.height}` : ""}`;
  if (m.kind === "pdf") return `PDF${m.pages ? `, страниц: ${m.pages}` : ""}`;
  if (m.kind === "text") return "текст";
  const ext = path.extname(m.name).slice(1).toLowerCase();
  return ext ? `файл ${ext}` : "файл";
}

export class Attachments {
  // Только в памяти. Повторная подготовка после перезапуска не блокирует цикл ядра.
  private readonly pdf = new Map<string, Pages>();
  private readonly loading = new Set<string>();

  private async preparePdf(id: string) {
    if (this.loading.has(id)) return;
    this.loading.add(id);
    try {
      const source = await fsp.readFile(this.file(id));
      const result = await renderPdf(source, LIMITS.pdfPages);
      const m = this.live(id);
      if (!m) return;
      if ("error" in result && result.invalid) this.writeMeta({ ...m, pdfIssue: result.error });
      this.pdf.set(id, result);
      const weight = () => [...this.pdf.values()].reduce((s, p) => s + ("bytes" in p ? p.bytes : 0), 0);
      while (this.pdf.size > 48 || weight() > 40 * MB) this.pdf.delete(this.pdf.keys().next().value!);
    } catch {
      if (this.live(id)) this.pdf.set(id, { error: "Не удалось открыть PDF. Приложи документ заново." });
    } finally { this.loading.delete(id); }
  }

  documentProblem(ids: readonly string[], native: boolean): string | null {
    let bytes = 0, text = 0;
    for (const id of new Set(ids)) {
      const m = this.live(id);
      if (!m) return "Вложение недоступно. Приложи его заново.";
      if (m.pdfIssue) return m.pdfIssue;
      if (m.kind === "image" || (native && m.kind === "pdf")) bytes += m.size;
      if (m.kind !== "pdf" || native) continue;
      const result = this.pdf.get(id);
      if (!result) {
        if (this.loading.size < LIMITS.uploads) void this.preparePdf(id);
        return PDF_PENDING;
      }
      if ("error" in result) return result.error;
      bytes += result.bytes;
      for (const page of result.pages) text += Buffer.byteLength(page.text);
    }
    return bytes > LIMITS.mediaPerMessage || text > LIMITS.textInlineTotal ? "Слишком много страниц PDF или изображений. Отправь частями." : null;
  }
  private uploads = 0;
  private readonly dir: string;
  /** Байтов вложения больше нет: всё, что из них сделано (миниатюра), уходит следом. */
  private readonly onGone: (id: string) => void;

  constructor(dir: string, onGone: (id: string) => void = () => undefined) {
    this.dir = dir;
    this.onGone = onGone;
  }

  private file(id: string) {
    return path.join(this.dir, id);
  }

  // ---------- приём ----------

  /**
   * Принять один файл потоком. В память он целиком не читается; `.part` переименовывается только после
   * проверок класса. Любой отказ и обрыв потока — `.part` удалён, на диске ничего не остаётся.
   */
  async receive(body: Readable, rawName: string): Promise<AttachmentMeta> {
    if (this.uploads >= LIMITS.uploads) throw fail(`Одновременно загружается не больше ${LIMITS.uploads} файлов — дождись, пока часть закончит.`, 429);
    this.uploads++;
    const id = randomUUID().replace(/-/g, "").slice(0, 16);
    const part = this.file(`${id}.part`);
    let size = 0;
    try {
      await fsp.mkdir(this.dir, { recursive: true });
      if (this.usage().bytes > LIMITS.quota) this.sweep();
      if (this.usage().bytes > LIMITS.quota) throw fail(`Папка вложений заполнена (${sizeText(LIMITS.quota)}): очисти её в настройках под полем ввода.`, 507);
      // Сверх лимита байты читаются и выбрасываются: так браузер дождётся ответа с причиной, а не оборвёт соединение.
      const counter = new Transform({
        transform(chunk: Buffer, _enc, cb) {
          size += chunk.length;
          if (size > 20 * LIMITS.file) cb(fail("Файл слишком большой", 413));
          else if (size > LIMITS.file) cb();
          else cb(null, chunk);
        },
      });
      await pipeline(body, counter, fs.createWriteStream(part, { flags: "wx" }));
      if (size > LIMITS.file) throw fail(`Файл ${sizeText(size)}, принимаю до ${sizeText(LIMITS.file)}: положи его в папку проекта и назови путь.`, 413);
      if (!size) throw fail("Файл пустой (0 байт) — прикладывать нечего.");
      const name = safeName(rawName);
      const meta: AttachmentMeta = { id, name, createdAt: Date.now(), ...(await this.classify(part, name, size)) };
      await fsp.rename(part, this.file(id));
      this.writeMeta(meta);
      if (meta.kind === "pdf") await this.preparePdf(id);
      return meta;
    } catch (e) {
      await fsp.rm(part, { force: true, maxRetries: 5, retryDelay: 40 }).catch(() => undefined);
      if (failCode(e)) throw e;
      throw fail("Загрузка оборвалась — файл не сохранён.");
    } finally {
      this.uploads--;
    }
  }

  /**
   * Сохранить текст, который создало само ядро (патч черновика правок): на диске он того же вида, что принятый
   * текстовый файл, — UTF-8 с замаскированными значениями хранилища ключей, под случайным id.
   */
  saveText(rawName: string, text: string, extra: Pick<AttachmentMeta, "draft"> = {}): AttachmentMeta {
    const out = Buffer.from(maskVault(text), "utf8");
    if (!out.length) throw fail("Текст пустой — сохранять нечего.");
    if (out.length > LIMITS.text) throw fail(`Текст ${sizeText(out.length)}, вложением хранится до ${sizeText(LIMITS.text)}.`, 413);
    fs.mkdirSync(this.dir, { recursive: true });
    const id = randomUUID().replace(/-/g, "").slice(0, 16);
    fs.writeFileSync(this.file(id), out, { flag: "wx" });
    const meta: AttachmentMeta = { id, name: safeName(rawName), kind: "text", mime: "text/plain", size: out.length, encoding: "UTF-8", createdAt: Date.now(), ...extra };
    this.writeMeta(meta);
    return meta;
  }

  /**
   * Сохранить картинку, которую увидел агент: байты из ответа инструмента, а не путь с диска. Тип — только по
   * первым байтам и только из четырёх форматов сырой отдачи; заявленный инструментом тип не учитывается.
   * Двоичное не маскируется: ключ на скриншоте останется на картинке.
   */
  saveSeen(bytes: Buffer, rawName: string, runId: string): FileRef {
    const s = sniff(bytes.subarray(0, 4096));
    if (!s || !("kind" in s) || s.kind !== "image") throw fail("формат не из тех, что показывает панель (PNG, JPEG, WebP, GIF)", 415);
    if (bytes.length > LIMITS.image) throw fail(`${sizeText(bytes.length)}, храню до ${sizeText(LIMITS.image)}`, 413);
    fs.mkdirSync(this.dir, { recursive: true });
    if (this.usage().bytes > LIMITS.quota) this.sweep();
    if (this.usage().bytes > LIMITS.quota) throw fail("папка вложений заполнена", 507);
    // Расширение имени — по настоящему формату: имя идёт в подпись и в «Скачать».
    const exts = s.mime === "image/jpeg" ? ["jpg", "jpeg"] : [s.mime.slice("image/".length)];
    const base = safeName(rawName);
    const name = exts.includes(path.extname(base).slice(1).toLowerCase()) ? base : safeName(`${base}.${exts[0]}`);
    const dim = imageSize(bytes, s.mime);
    const id = randomUUID().replace(/-/g, "").slice(0, 16);
    fs.writeFileSync(this.file(id), bytes, { flag: "wx" });
    const now = Date.now();
    this.writeMeta({ id, name, kind: "image", mime: s.mime, size: bytes.length, ...(dim?.width && dim.height ? dim : {}), createdAt: now, runId, sentAt: now, seen: true });
    return this.refs([id])[0]!;
  }

  /** Класс файла по содержимому и проверки класса. Текст перезаписывается в UTF-8 с замаскированными ключами хранилища. */
  private async classify(part: string, name: string, size: number): Promise<Pick<AttachmentMeta, "kind" | "mime" | "size" | "width" | "height" | "pages" | "encoding" | "masked">> {
    const fh = await fsp.open(part, "r");
    let head: Buffer;
    try {
      const buf = Buffer.alloc(Math.min(size, 4096));
      await fh.read(buf, 0, buf.length, 0);
      head = buf;
    } finally {
      await fh.close();
    }
    const s = sniff(head);
    if (s && "reject" in s) throw fail(s.reject, 415);
    if (s?.kind === "image") {
      if (size > LIMITS.image) throw fail(`Изображение ${sizeText(size)}, принимаю до ${sizeText(LIMITS.image)}: уменьши его или сохрани как JPEG.`, 413);
      const dim = imageSize(await fsp.readFile(part), s.mime);
      if (!dim || !dim.width || !dim.height) throw fail("Изображение повреждено или обрезано: открой его и сохрани заново как PNG или JPEG.", 415);
      if (Math.max(dim.width, dim.height) > LIMITS.imageSide) throw fail(`Изображение ${dim.width}×${dim.height}, принимаю до ${LIMITS.imageSide} px по стороне: уменьши его.`, 413);
      return { kind: "image", mime: s.mime, size, ...dim };
    }
    if (s?.kind === "pdf") {
      if (size > LIMITS.pdf) throw fail(`PDF ${sizeText(size)}, читаю до ${sizeText(LIMITS.pdf)}: раздели его или положи в папку проекта и назови путь.`, 413);
      const f = pdfFacts(await fsp.readFile(part));
      if (f.encrypted) throw fail("PDF защищён паролем: сними пароль и приложи снова.", 415);
      if (f.pages > LIMITS.pdfPages) throw fail(`В PDF ${f.pages} страниц, читаю до ${LIMITS.pdfPages}: раздели его на части.`, 413);
      return { kind: "pdf", mime: "application/pdf", size, ...(f.pages ? { pages: f.pages } : {}) };
    }
    if (s?.kind === "file") return { kind: "file", mime: s.mime, size };
    if (size > LIMITS.text) throw fail(`Файл ${sizeText(size)} без известного формата. Текст читаю до ${sizeText(LIMITS.text)}: положи его в папку проекта и назови путь.`, 413);
    const decoded = decodeText(await fsp.readFile(part), path.extname(name).slice(1).toLowerCase());
    if (!decoded) throw fail("Не узнал формат: это не изображение, не PDF, не текст и не архив. Такой файл не принимаю.", 415);
    const safe = maskVault(decoded.text);
    const masked = safe === decoded.text ? 0 : safe.split("[ключ]").length - decoded.text.split("[ключ]").length;
    const out = Buffer.from(safe, "utf8");
    await fsp.writeFile(part, out);
    return { kind: "text", mime: "text/plain", size: out.length, encoding: decoded.encoding, ...(masked ? { masked } : {}) };
  }

  // ---------- описания ----------

  private writeMeta(m: AttachmentMeta) {
    writeAtomic(this.file(`${m.id}.json`), JSON.stringify(m));
  }

  meta(id: unknown): AttachmentMeta | null {
    if (!validId(id)) return null;
    try {
      const m = JSON.parse(fs.readFileSync(this.file(`${id}.json`), "utf8")) as AttachmentMeta;
      return m && m.id === id ? m : null;
    } catch {
      return null;
    }
  }

  /** Описание файла, который ещё лежит на диске. */
  private live(id: unknown): AttachmentMeta | null {
    const m = this.meta(id);
    return m && !m.gone && fs.existsSync(this.file(m.id)) ? m : null;
  }

  private all(): AttachmentMeta[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return [];
    }
    return names.filter((n) => n.endsWith(".json") && ID_RE.test(n.slice(0, -5))).map((n) => this.meta(n.slice(0, -5))).filter((m): m is AttachmentMeta => !!m);
  }

  refs(ids: string[]): FileRef[] {
    const out: FileRef[] = [];
    for (const id of new Set(ids)) {
      const m = this.meta(id);
      if (m) out.push({ id: m.id, name: m.name, kind: m.kind, mime: m.mime, size: m.size, ...(m.width ? { width: m.width, height: m.height } : {}), ...(m.pages ? { pages: m.pages } : {}) });
    }
    return out;
  }

  /** Проверка набора вложений одного сообщения до отправки: всё существует и укладывается в лимиты. */
  checkMessage(ids: string[]): string[] {
    const uniq = [...new Set(ids)];
    if (uniq.length > LIMITS.perMessage) throw fail(`В одном сообщении до ${LIMITS.perMessage} вложений, а приложено ${uniq.length}: отправь частями.`);
    let media = 0;
    for (const id of uniq) {
      const m = this.live(id);
      if (!m) throw fail("Одно из вложений не найдено или уже удалено по сроку: убери его и приложи файл заново.");
      if (m.kind === "image" || m.kind === "pdf") media += m.size;
    }
    if (media > LIMITS.mediaPerMessage) throw fail(`Изображений и PDF на ${sizeText(media)}, в одном сообщении помещается до ${sizeText(LIMITS.mediaPerMessage)}: отправь частями.`, 413);
    return uniq;
  }

  markSent(ids: string[], runId: string) {
    for (const id of new Set(ids)) {
      const m = this.meta(id);
      if (m && !m.sentAt) this.writeMeta({ ...m, runId, sentAt: Date.now() });
    }
  }

  /** Программа не приняла реплику: её файлы снова не отправлены и возвращаются в поле вместе с текстом. */
  unmarkSent(ids: string[], runId: string) {
    for (const id of new Set(ids)) {
      const m = this.meta(id);
      if (!m?.sentAt || m.runId !== runId) continue;
      const { sentAt: _sent, runId: _run, ...rest } = m;
      this.writeMeta(rest);
    }
  }

  /** Убрать вложение, которое ещё не отправлено (крестик на чипе, отмена). */
  remove(id: string): boolean {
    const m = this.meta(id);
    if (!m) return false;
    if (m.sentAt) throw fail("Это вложение уже отправлено: оно удалится само по сроку хранения.", 409);
    this.erase(id);
    fs.rmSync(this.file(`${id}.json`), { force: true });
    return true;
  }

  // ---------- что уходит модели ----------

  /** Что из набора встраивается в сообщение блоком, а что остаётся ссылкой: большой текст, docx, архивы, медиа. */
  plan(ids: string[]): { embed: string[]; rest: string[]; missing: string[] } {
    const embed: string[] = [], rest: string[] = [], missing: string[] = [];
    let inline = 0;
    for (const id of new Set(ids)) {
      const m = this.live(id);
      if (!m) missing.push(id);
      else if (m.kind === "image" || m.kind === "pdf") embed.push(id);
      else if (m.kind === "text" && m.size <= LIMITS.textInline && inline + m.size <= LIMITS.textInlineTotal) {
        inline += m.size;
        embed.push(id);
      } else rest.push(id);
    }
    return { embed, rest, missing };
  }

  /**
   * Содержимое сообщения с вложениями: сначала изображения и документы, затем текст владельца со строкой на
   * каждое вложение, затем встроенные текстовые файлы. Без вложений — строка, как раньше. Собирается в момент
   * доставки: base64 не лежит ни в очереди, ни в журнале запуска. tool — у получателя есть инструмент attachment.
   */
  compose(body: string, ids: string[], opts: { tool: boolean; nativePdf?: boolean }): { content: string | ContentBlock[]; mediaBytes: number } {
    if (!ids.length) return { content: body, mediaBytes: 0 };
    const { embed, rest, missing } = this.plan(ids);
    const media: ContentBlock[] = [];
    const inline: ContentBlock[] = [];
    const lines: string[] = [];
    let mediaBytes = 0;
    for (const id of embed) {
      const m = this.meta(id)!;
      const tag = opts.tool ? `${m.id} · ` : "";
      if (m.kind === "text") {
        inline.push({ type: "text", text: `<attachment${opts.tool ? ` id="${m.id}"` : ""} name="${m.name.replace(/"/g, "'")}">\n${this.readText(m)}\n</attachment>` });
        lines.push(`[вложение ${tag}«${m.name}» · текст · ${sizeText(m.size)} — содержимое ниже]`);
        continue;
      }
      if (m.kind === "pdf" && opts.nativePdf === false) {
        const converted = this.pdf.get(id);
        if (!converted || "error" in converted) throw fail("Не удалось подготовить страницы PDF. Приложи файл заново.");
        converted.pages.forEach(({ text, png }, i) => {
          inline.push({ type: "text", text: `<attachment name="${m.name.replace(/"/g, "'")}" page="${i + 1}/${converted.pages.length}">\n${maskVault(text)}\n</attachment>` });
          if (png) inline.push({ type: "image", source: { type: "base64", media_type: "image/png", data: Buffer.from(png).toString("base64") } });
        });
        mediaBytes += converted.bytes;
        lines.push(`[вложение ${tag}«${m.name}» · PDF · ${converted.pages.length} стр. · содержимое ниже]`);
        continue;
      }
      const data = fs.readFileSync(this.file(m.id)).toString("base64");
      mediaBytes += m.size;
      if (m.kind === "image") media.push({ type: "image", source: { type: "base64", media_type: m.mime, data } });
      else media.push({ type: "document", source: { type: "base64", media_type: "application/pdf", data } });
      lines.push(`[вложение ${tag}«${m.name}» · ${kindText(m)} · ${sizeText(m.size)}]`);
    }
    for (const id of rest) {
      const m = this.meta(id)!;
      const how = !opts.tool
        ? "не встроено"
        : m.kind === "text"
          ? `читай по страницам инструментом attachment (страниц: ${this.pageCount(m)})`
          : "сам не читаю; исполнителю файл передаётся параметром files у dispatch_worker";
      lines.push(`[вложение ${opts.tool ? `${m.id} · ` : ""}«${m.name}» · ${kindText(m)} · ${sizeText(m.size)} — ${how}]`);
    }
    for (const id of missing) lines.push(`[вложение ${validId(id) ? id : "?"} недоступно: удалено по сроку]`);
    const text = [body.trim(), lines.join("\n")].filter(Boolean).join("\n\n");
    return { content: [...media, { type: "text", text }, ...inline], mediaBytes };
  }

  /** Текст вложения. Маскировка повторяется на каждом выходе: ключ могли добавить в хранилище позже. */
  private readText(m: AttachmentMeta): string {
    return maskVault(fs.readFileSync(this.file(m.id), "utf8"));
  }

  private pageCount(m: AttachmentMeta): number {
    return Math.max(1, Math.ceil(m.size / LIMITS.page));
  }

  /** Страница большого текста: границы сдвигаются до начала символа UTF-8. Нумерация с единицы. */
  textPage(id: string, page = 1): { text: string; page: number; pages: number } {
    const m = this.live(id);
    if (!m || m.kind !== "text") throw fail("Текстового вложения с таким id нет.", 404);
    const buf = fs.readFileSync(this.file(m.id));
    const pages = this.pageCount(m);
    const n = Math.min(Math.max(1, Math.floor(page) || 1), pages);
    const edge = (i: number) => {
      let p = Math.min(i, buf.length);
      while (p < buf.length && (buf[p]! & 0xc0) === 0x80) p++;
      return p;
    };
    return { text: maskVault(buf.subarray(edge((n - 1) * LIMITS.page), edge(n * LIMITS.page)).toString("utf8")), page: n, pages };
  }

  /** Что вернуть инструменту Джарвиса attachment: картинка блоком, текст страницей, прочее — описанием. */
  forTool(id: unknown, page?: number): ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] {
    const m = this.meta(id);
    if (!m) return [{ type: "text", text: "Вложения с таким id нет. Идентификатор — 16 знаков из строки «[вложение …]» в сообщении владельца." }];
    const head = `«${m.name}» · ${kindText(m)} · ${sizeText(m.size)}`;
    if (!this.live(m.id)) return [{ type: "text", text: `${head} — файл удалён по сроку хранения. Попроси владельца приложить его снова.` }];
    if (m.kind === "image") return [{ type: "image", data: fs.readFileSync(this.file(m.id)).toString("base64"), mimeType: m.mime }, { type: "text", text: head }];
    if (m.kind === "text") {
      const p = this.textPage(m.id, page);
      return [{ type: "text", text: `${head} · страница ${p.page} из ${p.pages}${m.encoding && m.encoding !== "UTF-8" ? ` · исходная кодировка ${m.encoding}` : ""}\n\n${p.text}` }];
    }
    if (m.kind === "pdf") return [{ type: "text", text: `${head}. PDF приходит только вместе с сообщением владельца: заново открыть его инструментом нельзя. Если содержимое уже выпало из контекста, попроси приложить PDF ещё раз.` }];
    return [{ type: "text", text: `${head}. Этот формат ты не читаешь. Исполнителю файл передаётся параметром files у dispatch_worker: ядро положит копию в папку проекта.` }];
  }

  // ---------- отдача в панель ----------

  /** Начало текста для чипа и предпросмотра. */
  preview(m: AttachmentMeta): string | null {
    if (m.kind !== "text" || !this.live(m.id)) return null;
    return this.textPage(m.id, 1).text.slice(0, 2000);
  }

  /**
   * Заголовки и тело сырой отдачи. Тип — только из белого списка: всё, что браузер мог бы открыть страницей
   * в адресе ядра (SVG, HTML), уходит как скачивание; текст — text/plain под маскировкой.
   */
  raw(id: string): { headers: Record<string, string>; file?: string; body?: Buffer } {
    const m = this.meta(id);
    if (!m) throw fail("Нет такого вложения", 404);
    if (!this.live(id)) throw fail("Файл удалён по сроку хранения", 410);
    const isImage = m.kind === "image" && (IMAGE_MIME as readonly string[]).includes(m.mime);
    const type = isImage ? m.mime : m.kind === "pdf" ? "application/pdf" : m.kind === "text" ? "text/plain; charset=utf-8" : "application/octet-stream";
    const headers: Record<string, string> = {
      "content-type": type,
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "cross-origin-resource-policy": "same-origin",
      "cache-control": m.kind === "text" ? "no-store" : "private, max-age=31536000, immutable",
    };
    if (!isImage) headers["content-disposition"] = `attachment; filename*=UTF-8''${encodeURIComponent(m.name)}`;
    if (m.kind === "text") return { headers, body: Buffer.from(this.readText(m), "utf8") };
    return { headers, file: this.file(m.id) };
  }

  // ---------- копия в проект ----------

  /**
   * Положить копию в <проект>/.jarvis-inbox/<запуск>/ и вернуть путь относительно проекта. Существующий файл
   * не затирается; текст копируется с маскировкой; папка закрывается от git строкой в .git/info/exclude.
   */
  copyToProject(id: string, projectDir: string, runId: string): string {
    const m = this.live(id);
    if (!m) throw fail("Вложение не найдено или уже удалено по сроку.");
    if (!/^[\w-]{1,40}$/.test(runId)) throw fail("Недопустимый идентификатор запуска");
    const root = path.resolve(projectDir);
    const dir = path.join(root, ".jarvis-inbox", runId);
    fs.mkdirSync(dir, { recursive: true });
    excludeFromGit(root);
    const ext = path.extname(m.name);
    const stem = m.name.slice(0, m.name.length - ext.length);
    for (let i = 1; i <= 50; i++) {
      const dest = path.join(dir, i === 1 ? m.name : `${stem} (${i})${ext}`);
      if (path.dirname(dest) !== dir) throw fail("Недопустимое имя файла");
      try {
        if (m.kind === "text") fs.writeFileSync(dest, this.readText(m), { flag: "wx" });
        else fs.copyFileSync(this.file(m.id), dest, fs.constants.COPYFILE_EXCL);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "EEXIST") continue;
        throw fail(`Не удалось положить файл в папку проекта: ${(e as NodeJS.ErrnoException).code ?? "ошибка записи"}`, 500);
      }
      this.writeMeta({ ...this.meta(id)!, copies: [...(this.meta(id)!.copies ?? []), dest] });
      return path.relative(root, dest).replace(/\\/g, "/");
    }
    throw fail("В папке .jarvis-inbox уже 50 файлов с таким именем", 409);
  }

  // ---------- срок жизни ----------

  usage(): { files: number; bytes: number } {
    let files = 0, bytes = 0;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return { files, bytes };
    }
    for (const n of names) {
      if (!ID_RE.test(n)) continue;
      try {
        bytes += fs.statSync(this.file(n)).size;
        files++;
      } catch {
        // файл исчез между чтением папки и stat
      }
    }
    return { files, bytes };
  }

  /**
   * Удалить байты вложения и его копии в проектах; описание остаётся с отметкой gone. Только записанные пути, без рекурсии.
   * Копию, которую в проекте изменили, ядро не трогает: это уже работа исполнителя или владельца.
   * У картинки, которую увидел агент, описание уходит вместе с байтами: их за неделю бывают сотни.
   */
  private drop(m: AttachmentMeta, now: number) {
    // Сверка — пока хранимые байты на месте
    const same = (m.copies ?? []).filter((c) => this.untouched(m, c));
    this.erase(m.id);
    if (m.seen) return void fs.rmSync(this.file(`${m.id}.json`), { force: true });
    for (const c of same) {
      try {
        fs.rmSync(c, { force: true });
        fs.rmdirSync(path.dirname(c));
        fs.rmdirSync(path.dirname(path.dirname(c)));
      } catch {
        // в папке остались другие файлы — она не трогается
      }
    }
    this.writeMeta({ ...m, copies: undefined, gone: now });
  }

  private erase(id: string) {
    this.pdf.delete(id);
    fs.rmSync(this.file(id), { force: true });
    this.onGone(id);
  }

  /** Копия в проекте та же, какой её положило ядро. Не прочиталась — считается изменённой: лишний файл лучше потерянной правки. */
  private untouched(m: AttachmentMeta, copy: string): boolean {
    try {
      if (m.kind !== "text" && fs.statSync(copy).size !== m.size) return false;
      const now = fs.readFileSync(copy);
      // Текст ложится в проект под маскировкой, и хранилище ключей с тех пор могло измениться: подойдёт и нынешний вид, и хранимый
      const was = fs.readFileSync(this.file(m.id));
      return now.equals(was) || (m.kind === "text" && now.equals(Buffer.from(this.readText(m), "utf8")));
    } catch {
      return false;
    }
  }

  /**
   * Уборка: незаконченные загрузки, неотправленное старше суток, отправленное старше срока (у картинок, которые увидел
   * агент, срок свой и короче), затем сверх квоты — сначала такие картинки, потом самые старые отправленные.
   * sentMs: 0 — «очистить сейчас»: всё отправленное. Возвращает число удалённых файлов.
   * ponytail: описания удалённых файлов (сотни байт) копятся без срока; понадобится — убирать те, чьи запуски уже не в журнале.
   */
  sweep(opts: { now?: number; sentMs?: number; partMs?: number } = {}): number {
    const now = opts.now ?? Date.now();
    const sentMs = opts.sentMs ?? LIMITS.sentMs;
    let removed = 0;
    let names: string[] = [];
    try {
      names = fs.readdirSync(this.dir);
    } catch {
      return 0;
    }
    for (const n of names) {
      if (!n.endsWith(".part") || !ID_RE.test(n.slice(0, -5))) continue;
      try {
        // partMs: 0 — старт ядра: загрузок ещё нет, любой .part остался от прошлого процесса
        if (opts.partMs === 0 || now - fs.statSync(this.file(n)).mtimeMs >= (opts.partMs ?? 3600e3)) fs.rmSync(this.file(n), { force: true });
      } catch {
        // уже убран
      }
    }
    const kept: AttachmentMeta[] = [];
    for (const m of this.all()) {
      if (m.gone || !fs.existsSync(this.file(m.id))) continue;
      if (!m.sentAt) {
        if (now - m.createdAt >= LIMITS.unsentMs) {
          this.erase(m.id);
          fs.rmSync(this.file(`${m.id}.json`), { force: true });
          removed++;
        }
      } else if (now - m.sentAt >= (m.seen ? Math.min(sentMs, LIMITS.seenMs) : sentMs)) {
        this.drop(m, now);
        removed++;
      } else kept.push(m);
    }
    let bytes = this.usage().bytes;
    for (const m of kept.sort((a, b) => Number(!a.seen) - Number(!b.seen) || (a.sentAt ?? 0) - (b.sentAt ?? 0))) {
      if (bytes <= LIMITS.quota) break;
      bytes -= m.size;
      this.drop(m, now);
      removed++;
    }
    return removed;
  }
}

/** Закрыть .jarvis-inbox от git локальным файлом .git/info/exclude: в .gitignore и в дифф проекта ничего не попадает. */
function excludeFromGit(projectDir: string) {
  const git = (args: string[]) => spawnSync("git", ["-C", projectDir, ...args], { windowsHide: true, timeout: 10e3, encoding: "utf8" });
  // 0 — путь уже закрыт, 1 — не закрыт, прочее — не репозиторий или git не ответил
  if (git(["check-ignore", "-q", ".jarvis-inbox/x"]).status !== 1) return;
  const where = git(["rev-parse", "--git-path", "info/exclude"]);
  const rel = where.status === 0 ? where.stdout.trim() : "";
  if (!rel) return;
  const file = path.resolve(projectDir, rel);
  try {
    const cur = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `${cur}${cur && !cur.endsWith("\n") ? "\n" : ""}# файлы, которые Jarvis передал исполнителю\n.jarvis-inbox/\n`);
  } catch {
    // закрыть не вышло — копия всё равно нужна исполнителю, а git status покажет папку владельцу
  }
}
