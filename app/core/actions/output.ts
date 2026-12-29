// Вывод команды проекта: строки без управляющих кодов терминала, потолок объёма, местные адреса. Маскировка — при показе, по
// целым строкам: секрет, разрезанный между порциями вывода, фильтр бы не узнал. Поэтому у незаконченной строки последнее
// слово ждёт продолжения, и начало ключа на экран не попадает.
import { stripVTControlCharacters } from "node:util";
import { maskVault, redact, vaultPart, vaultStamp } from "../redact.ts";
import { textOf } from "./decode.ts";

/** Столько знаков вывода держит ядро; раньше — отброшено, и панель говорит сколько. */
export const OUTPUT_MAX = 200_000;
/**
 * Показанная строка не длиннее этого, а маскируется с запасом: секрет на границе виден фильтру целиком. Без предела строка в
 * 150 тысяч знаков (сжатый код) держала фильтр 21 с, а с ним и всё ядро (замер 2026-12-26).
 */
const LINE_SHOWN = 2000;
const LINE_KEPT = 3000;
/** Строка без перевода длиннее этого считается законченной: иначе она копилась бы без предела. */
const LINE_RAW = 64 * 1024;
/** Конец такой строки переходит в следующую: ключ на разрезе остаётся целым. */
const LINE_CARRY = 4096;
const URLS_MAX = 4;

const LOCAL_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])(?!\.?[\w-])(?::\d{1,5})?(?:\/[\w./~%-]*)?/gi;

/** Адреса этого компьютера в строке: без параметров — в них бывает токен входа (Jupyter). */
export function localUrls(line: string): string[] {
  return [...line.matchAll(LOCAL_URL)].flatMap((m) => {
    try {
      const u = new URL(m[0].replace(/[.,]+$/, ""));
      // «Слушаю на всех адресах» браузер не откроет: это тот же компьютер
      if (u.hostname === "0.0.0.0" || u.hostname === "[::]") u.hostname = "localhost";
      return [u.href];
    } catch {
      return [];
    }
  });
}

/** Строка, какой её увидел бы человек в терминале: цвета сняты, от перерисованной через \r остаётся последнее. */
function plainLine(raw: string): string {
  const s = stripVTControlCharacters(raw);
  const last = s.includes("\r") ? (s.split("\r").findLast((x) => x.trim()) ?? "") : s;
  return last.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "");
}

/** Строка, сколько знаков у неё отрезано, и она же под маскировкой, когда её уже показывали. */
interface Line {
  raw: string;
  over: number;
  safe?: string;
}

export class OutputLog {
  /** Растёт с каждой порцией: панель спрашивает только новое. */
  rev = 0;
  /** Сколько знаков начала отброшено. */
  dropped = 0;
  readonly urls: string[] = [];
  private lines: Line[] = [];
  private size = 0;
  private readonly open = { out: NOTHING, err: NOTHING };
  private shown = { rev: -1, stamp: -1, text: "" };

  /** Порция вывода. true — в ней новый местный адрес. */
  push(from: "out" | "err", chunk: Buffer): boolean {
    this.rev++;
    const had = this.urls.length;
    let rest = this.open[from].length ? Buffer.concat([this.open[from], chunk]) : chunk;
    for (let n = rest.indexOf(10); n >= 0; n = rest.indexOf(10)) {
      this.add(rest.subarray(0, n));
      rest = rest.subarray(n + 1);
    }
    if (rest.length > LINE_RAW) {
      const cut = Math.max(wordAt(rest), rest.length - LINE_CARRY);
      this.add(rest.subarray(0, cut));
      rest = rest.subarray(cut);
    }
    // Копия: порция целиком не должна жить в памяти из-за хвоста
    this.open[from] = Buffer.from(rest);
    return this.urls.length > had;
  }

  /** Команда кончилась: незаконченные строки — тоже вывод. */
  end() {
    for (const from of ["out", "err"] as const) {
      const rest = this.open[from];
      this.open[from] = NOTHING;
      if (rest.length) this.add(rest);
    }
    this.rev++;
  }

  private add(raw: Buffer) {
    const line = plainLine(textOf(raw).replace(/\r$/, ""));
    for (const found of localUrls(line)) {
      // Ключ бывает и в пути адреса: от такого остаётся сам сервер. Адрес уходит в файл исходов, поэтому судится здесь
      const u = redact(found) === found ? found : `${new URL(found).origin}/`;
      if (this.urls.length < URLS_MAX && !this.urls.includes(u)) this.urls.push(u);
    }
    const kept = keep(line);
    this.lines.push(kept);
    this.size += kept.raw.length + 1;
    if (this.size <= OUTPUT_MAX) return;
    let n = 0;
    while (this.size > OUTPUT_MAX && n < this.lines.length - 1) {
      const gone = this.lines[n++]!.raw.length + 1;
      this.size -= gone;
      this.dropped += gone;
    }
    this.lines.splice(0, n);
  }

  /** Весь удержанный вывод под маскировкой. */
  text(): string {
    const stamp = vaultStamp();
    if (this.shown.rev === this.rev && this.shown.stamp === stamp) return this.shown.text;
    if (this.shown.stamp !== stamp) for (const l of this.lines) l.safe = undefined;
    const done = this.lines.map((l) => l.raw).join("\n");
    const open = [this.open.out, this.open.err].map((b) => this.started(done, b)).filter((l) => l !== null);
    // Ключ хранилища в несколько строк пришёл не весь: его начало ждёт конца
    const wait = vaultPart(done);
    const lines: Line[] = wait ? done.slice(0, -wait).split("\n").map((l) => keep(l)) : this.lines;
    const all = [...lines, ...(wait ? [WAITING] : []), ...open];
    const raw = all.map((l) => l.raw).join("\n");
    // Ключ из хранилища бывает и в несколько строк: такой ищется по всему куску, до построчных правил
    const vault = maskVault(raw);
    const text = vault === raw ? all.map((l) => (l.safe ??= shorten(redact(l.raw), l.over))).join("\n") : vault.split("\n").map((l) => shorten(redact(l), 0)).join("\n");
    this.shown = { rev: this.rev, stamp, text };
    return text;
  }

  /** Незаконченная строка без последнего слова: оно может оказаться началом ключа. null — показать нечего. */
  private started(done: string, b: Buffer): Line | null {
    if (!b.length) return null;
    const line = plainLine(textOf(b.subarray(0, wordAt(b))));
    const wait = vaultPart(`${done}\n${line}`);
    return keep(`${wait ? line.slice(0, -wait) : line}…`);
  }
}

const NOTHING = Buffer.alloc(0);
const WAITING: Line = { raw: "…", over: 0 };
/** Где начинается последнее слово строки: после пробела, табуляции или возврата каретки. */
const wordAt = (b: Buffer) => Math.max(b.lastIndexOf(32), b.lastIndexOf(9), b.lastIndexOf(13)) + 1;

const keep = (line: string): Line => ({ raw: line.slice(0, LINE_KEPT), over: Math.max(0, line.length - LINE_KEPT) });
const shorten = (l: string, over: number) => (l.length > LINE_SHOWN ? `${l.slice(0, LINE_SHOWN)} … ещё ${l.length - LINE_SHOWN + over} знаков` : l);
