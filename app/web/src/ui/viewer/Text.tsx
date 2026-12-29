// Текст: код с номерами строк, Markdown и таблица из CSV.
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { sizeText } from "../../lib/attachments.ts";
import { FileScope, useHljs, withBase, type FileText, type Shown } from "../../lib/files.ts";
import { escapeHtml, htmlLines, langOf, parseCsv } from "../../lib/filetext.ts";
import { Markdown } from "../Markdown.tsx";
import { Miss, Wait, focusOn, useLoad } from "./parts.tsx";
import type { ViewProps } from "./registry.tsx";
import { Table } from "./Table.tsx";

/** Вид, которому нужен текст файла: загрузка, пустой файл и слова об обрезанном — общие. */
const textual = (draw: (text: string, p: ViewProps) => ReactNode, line?: (f: Shown) => number | undefined) =>
  function TextView(p: ViewProps) {
    const { data, error, retry } = useLoad(p.f.text, [p.f]);
    if (error) return <Miss error={error} retry={retry} />;
    if (!data) return <Wait />;
    if (!data.text) return <div className="fv-miss faint">Файл пустой.</div>;
    return (
      <>
        <Cut data={data} line={line?.(p.f)} />
        {draw(data.text, p)}
      </>
    );
  };

export const CodeView = textual((text, { f, wrap }) => <CodeText f={f} text={text} wrap={wrap} />, (f) => f.line);
export const CsvView = textual((text) => <CsvTable text={text} />);
export const MarkdownView = textual((text, { f, source }) => (
  <div className="fv-doc" tabIndex={0} ref={focusOn}>
    {/* Ссылки документа считаются от его собственной папки */}
    <FileScope value={source.from === "disk" ? withBase(source.scope, f.path!) : ""}>
      <Markdown source={text} />
    </FileScope>
  </div>
));

function CsvTable({ text }: { text: string }) {
  return <Table rows={useMemo(() => parseCsv(text), [text])} />;
}

function Cut({ data, line }: { data: FileText; line?: number }) {
  if (!data.cut) return null;
  return (
    <p className="fv-cut" role="note">
      Файл большой: показано начало, {sizeText(data.text.length)}.{line ? ` Строка ${line} может быть дальше.` : ""} Целиком — «Скачать» или Проводник.
    </p>
  );
}

const BLOCK = 200;
/** Раскраска идёт в основном потоке: больше этого она заметно подвесила бы окно. */
const COLOR_MAX = 600_000;
/** Одна строка длиннее (сжатый код) вешает раскладку текста: показывается её начало. */
const LINE_MAX = 10_000;

/** Одна строка JSON на весь файл читается только разложенной; числа длиннее 15 знаков при этом потеряли бы точность. */
function pretty(f: Shown, text: string): string {
  if (f.kind !== "json" || text.length > 2_000_000 || text.trim().split("\n", 4).length > 3 || /\d{16}/.test(text)) return text;
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** Код с номерами строк. Строки собраны блоками, и браузер раскладывает только видимые: файл в сто тысяч строк листается ровно. */
function CodeText({ f, text, wrap }: { f: Shown; text: string; wrap: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => pretty(f, text).replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n"), [f, text]);
  const color = text.length <= COLOR_MAX && lines.every((l) => l.length <= LINE_MAX);
  const hljs = useHljs(color);
  const [painted, setPainted] = useState<string[] | null>(null);
  // Сначала текст, раскраска — следующим кадром: файл виден сразу
  useEffect(() => {
    const language = langOf(f.name);
    if (!hljs || !color || !hljs.getLanguage(language)) return;
    const t = setTimeout(() => setPainted(htmlLines(hljs.highlight(lines.join("\n"), { language }).value)), 30);
    return () => clearTimeout(t);
  }, [hljs, color, f.name, lines]);
  const blocks = useMemo(() => {
    const rows = painted ?? lines.map((l) => (l.length > LINE_MAX ? `${escapeHtml(l.slice(0, LINE_MAX))}<i class="fv-long"> … ещё ${(l.length - LINE_MAX).toLocaleString("ru-RU")} знаков</i>` : escapeHtml(l)));
    const out: string[] = [];
    for (let i = 0; i < rows.length; i += BLOCK)
      out.push(rows.slice(i, i + BLOCK).map((r, k) => `<div class="fv-line${i + k + 1 === f.line ? " is-target" : ""}" data-n="${i + k + 1}">${r || "<br>"}</div>`).join(""));
    return out;
  }, [lines, painted, f.line]);
  useEffect(() => focusOn(box.current), []);
  useEffect(() => {
    if (f.line) box.current?.querySelector(`[data-n="${Math.min(f.line, lines.length)}"]`)?.scrollIntoView({ block: "center" });
  }, [f.line, lines]);
  return (
    <div className={`fv-code mono ${wrap ? "is-wrap" : ""}`} ref={box} tabIndex={0} aria-label={`Текст файла, строк: ${lines.length}`} style={{ "--fv-gutter": `${String(lines.length).length}ch` } as React.CSSProperties}>
      {blocks.map((html, i) => (
        <div key={i} className="fv-block" style={{ containIntrinsicHeight: `auto ${Math.min(BLOCK, lines.length - i * BLOCK) * 20}px` }} dangerouslySetInnerHTML={{ __html: html }} />
      ))}
    </div>
  );
}
