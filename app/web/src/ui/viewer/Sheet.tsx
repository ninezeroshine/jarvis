// XLSX: листы — вкладками, таблица — та же, что у CSV. Разбор — в отдельном потоке.
import { useState } from "react";
import { Miss, Wait, useLoad } from "./parts.tsx";
import type { ViewProps } from "./registry.tsx";
import type { Book } from "./sheet.worker.ts";
import { Table } from "./Table.tsx";
import { askWorker, instead } from "./worker.ts";

const NONE: Book = { sheets: [], cut: false };

export default function SheetView({ f, bad }: ViewProps) {
  const [at, setAt] = useState(0);
  const { data, error, pct, retry } = useLoad(async (onPct, stop) => {
    const file = await (await f.blob(onPct, stop)).arrayBuffer();
    return askWorker<Book>(new Worker(new URL("./sheet.worker.ts", import.meta.url), { type: "module" }), file, stop).catch((e: Error) => (bad(instead("Таблица не разобралась:", e.message)), NONE));
  }, [f]);
  if (error) return <Miss error={error} retry={retry} />;
  if (!data) return <Wait pct={pct} />;
  const { sheets, cut } = data, sheet = sheets[at];
  return (
    <>
      {cut && (
        <p className="fv-cut" role="note">
          {sheets.length > 1 ? "Книга большая: у длинных листов показано начало." : "Таблица большая: показано начало."} Целиком — «Скачать» или Проводник.
        </p>
      )}
      {sheets.length > 1 && (
        <div className="fv-tabs" role="group" aria-label="Листы таблицы">
          {sheets.map((s, i) => (
            <button key={i} type="button" className="btn btn-sm btn-ghost" aria-pressed={i === at} onClick={() => setAt(i)}>
              {s.name}
            </button>
          ))}
        </div>
      )}
      {sheet?.rows.length ? <Table key={at} rows={sheet.rows} /> : <div className="fv-miss faint">{sheet?.lost ? "Этот лист сюда не поместился: он есть в самом файле." : "Лист пустой."}</div>}
    </>
  );
}
