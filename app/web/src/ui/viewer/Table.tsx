// Таблица на экране: первая строка — заголовок, длинная показывается частями.
import { useState } from "react";
import { focusOn } from "./parts.tsx";

const ROWS = 500;
const COLS = 100;
/** Знаков в ячейке и во всей добавленной части: раскладка таблицы с мегабайтами текста держит окно секундами. */
const CELL = 2000, TEXT = 500_000;
type Row = readonly string[];

/** Где кончится следующая часть, если начать с строки from и взять не больше n. */
function part(rows: readonly Row[], from: number, n: number): number {
  let i = from;
  for (let left = TEXT; i < rows.length && i < from + n && left > 0; i++) left -= rows[i]!.reduce((sum, c) => sum + Math.min(c.length, CELL), 0);
  return i;
}
const words = (c: string) =>
  c.length > CELL ? (
    <>
      {c.slice(0, CELL)}
      <i className="fv-long"> … ещё {(c.length - CELL).toLocaleString("ru-RU")} знаков</i>
    </>
  ) : (
    c
  );

export function Table({ rows }: { rows: readonly Row[] }) {
  const [end, setEnd] = useState(() => part(rows, 1, ROWS));
  const head = rows[0] ?? [];
  const rest = rows.length - 1, upTo = end - 1;
  return (
    <div className="fv-table" tabIndex={0} ref={focusOn} aria-label="Таблица">
      <table>
        <thead>
          <tr>
            <th className="fv-num">#</th>
            {head.slice(0, COLS).map((c, i) => (
              <th key={i}>{words(c)}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.slice(1, end).map((r, i) => (
            <tr key={i}>
              <td className="fv-num">{i + 1}</td>
              {r.slice(0, COLS).map((c, k) => (
                <td key={k}>{words(c)}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      <p className="fv-foot faint">
        {rest > upTo ? `Показано ${upTo.toLocaleString("ru-RU")} строк из ${rest.toLocaleString("ru-RU")}` : `Строк: ${rest.toLocaleString("ru-RU")}`}
        {head.length > COLS ? ` · столбцов ${COLS} из ${head.length}` : ""}
        {rest > upTo && (
          <button type="button" className="btn btn-sm" onClick={() => setEnd(part(rows, end, ROWS * 4))}>
            Показать ещё
          </button>
        )}
      </p>
    </div>
  );
}
