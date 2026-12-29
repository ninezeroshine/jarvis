import readXlsx from "read-excel-file/universal-single-thread";
import { TEXT_SHOWN } from "../../../../core/view-rules.ts";
import { answer } from "./worker.ts";
import { pack, unzip } from "./zip.ts";

export interface Book {
  /** lost — на этот лист места уже не хватило. */
  sheets: { name: string; rows: string[][]; lost: boolean }[];
  /** Показано не всё: у больших листов только начало. */
  cut: boolean;
}

/** Столько уходит на экран: строк и столбцов листа, ячеек во всей книге и хотя бы в листе, знаков в ячейке (предел самого Excel). */
const MAX = { rows: 20_000, cols: 100, cells: 1e6, least: 1e4, word: 32_767 };

const numeral = new Intl.NumberFormat("ru-RU", { useGrouping: false, maximumFractionDigits: 10 });
// Дата в ячейке — без часового пояса: библиотека отдаёт её полуночью по Гринвичу
const day = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", dateStyle: "short" });
const moment = new Intl.DateTimeFormat("ru-RU", { timeZone: "UTC", dateStyle: "short", timeStyle: "short" });
function cell(v: unknown): string {
  if (v === null || v === undefined) return "";
  if (v instanceof Date) return Number.isNaN(+v) ? "" : (+v % 86400e3 ? moment : day).format(v);
  if (typeof v === "number") return numeral.format(v);
  if (typeof v === "boolean") return v ? "да" : "нет";
  return String(v).slice(0, MAX.word);
}

/** Буквы столбца — номером и обратно: A — 1, AA — 27. */
const columnOf = (letters: string) => [...letters].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
const lettersOf = (n: number): string => (n ? lettersOf(Math.floor((n - 1) / 26)) + String.fromCharCode(65 + ((n - 1) % 26)) : "");
const ADDRESS = /\sr\s*=\s*(["'])([A-Z]*)(\d*)\1/;

/**
 * Начало листа. Библиотека строит таблицу целиком, от первой ячейки до самой дальней: одна запись в углу листа — это
 * семнадцать миллиардов пустых ячеек. Поэтому лишнее уходит из разметки до неё, а адреса оставшегося пишутся заново: чего не
 * разобрали здесь, то и библиотека по-своему не прочтёт. room — сколько ячеек ещё можно взять.
 */
function start(xml: string, room: number): { xml: string; cells: number; cut: boolean } {
  const data = /<((?:\w+:)?)sheetData\b[^>]*>/.exec(xml);
  if (!data) return { xml, cells: 0, cut: false };
  const p = data[1]!, from = data.index + data[0].length, close = xml.indexOf(`</${p}sheetData`, from);
  const body = xml.slice(from, close < 0 ? (data[0].endsWith("/>") ? from : undefined) : close);
  const out = [xml.slice(0, data.index), `<${p}sheetData>`];
  let at = 0, row = 0, col = 0, wide = 0, cut = false;
  for (const m of body.matchAll(/<((?:\w+:)?)(row|c)(\s[^>]*?)?(\/?)>/g)) {
    // Содержимое ячейки, которая не поместилась
    if (m.index < at) continue;
    const [all, pre, tag, attrs = "", empty] = m, own = ADDRESS.exec(attrs);
    out.push(body.slice(at, m.index));
    at = m.index + all.length;
    if (tag === "row") {
      row = +(own?.[3] || row + 1);
      col = 0;
      if ((cut ||= row > MAX.rows || row * wide > room)) {
        at = body.length;
        break;
      }
    } else {
      col = own?.[2] ? columnOf(own[2]) : col + 1;
      if (col > MAX.cols) {
        cut = true;
        const end = empty ? at : body.indexOf(`</${pre}c>`, at);
        at = end < 0 ? body.length : empty ? end : end + pre!.length + 4;
        continue;
      }
      wide = Math.max(wide, col);
    }
    out.push(`<${pre}${tag} r="${tag === "c" ? lettersOf(col) : ""}${row}"${attrs.replace(ADDRESS, "")}${empty}>`);
  }
  out.push(body.slice(at), `</${p}sheetData></${p}worksheet>`);
  return { xml: out.join(""), cells: row * wide, cut };
}

answer(async (file: ArrayBuffer) => {
  // Сводные таблицы, картинки и диаграммы на экран не идут
  const files = unzip(new Uint8Array(file), (name) => /\.(xml|rels)$/i.test(name) && !/\/(pivotCache|pivotTables|drawings|charts|externalLinks)\//i.test(name));
  let room = MAX.cells, text = TEXT_SHOWN, cut = false;
  for (const [name, raw] of Object.entries(files)) {
    const xml = new TextDecoder().decode(raw);
    if (!xml.includes("sheetData")) continue;
    const some = start(xml, Math.max(room, MAX.least));
    room -= some.cells;
    cut ||= some.cut;
    files[name] = new TextEncoder().encode(some.xml);
  }
  const sheets = (await readXlsx(pack(files))).map(({ sheet, data }) => {
    const rows: string[][] = [];
    for (const r of data) {
      const words = r.map(cell);
      text -= words.reduce((n, w) => n + w.length, 0);
      if (text < 0) break;
      rows.push(words);
    }
    cut ||= rows.length < data.length;
    return { name: sheet, rows, lost: !rows.length && data.length > 0 };
  });
  return { ok: { sheets, cut } satisfies Book };
});
