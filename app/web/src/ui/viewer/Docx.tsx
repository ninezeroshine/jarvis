// DOCX: разбор — mammoth в отдельном потоке, показ — рамка, где скрипты не работают вовсе. Источник у рамки панели, чтобы окно
// слышало в ней клавиши и листание. Свой запрет сети строже правил панели: документ показывает только то, что лежит в нём самом.
import { useRef } from "react";
import { Miss, Wait, useLoad } from "./parts.tsx";
import type { ViewProps } from "./registry.tsx";
import { askWorker, instead } from "./worker.ts";

const SHUT = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">`;
const STYLE = `:root{color-scheme:light}body{max-width:760px;margin:0 auto;padding:28px 20px 64px;font:16px/1.6 "Segoe UI",Roboto,system-ui,sans-serif;color:#1b1b1f;background:#fff;overflow-wrap:break-word}
h1,h2,h3,h4{line-height:1.25;margin:1.5em 0 .5em}h1{font-size:1.7em}h2{font-size:1.35em}h3{font-size:1.15em}p{margin:0 0 .8em}img{max-width:100%;height:auto}a{color:#1a56c4}
table{display:block;max-width:100%;overflow-x:auto;border-collapse:collapse;margin:0 0 1em}td,th{border:1px solid #d5d5da;padding:6px 10px;vertical-align:top}td p,th p{margin:0}`;

export default function DocxView({ f, bad, adopt }: ViewProps) {
  const frame = useRef<HTMLIFrameElement>(null);
  const { data, error, pct, retry } = useLoad(async (onPct, stop) => {
    const file = await (await f.blob(onPct, stop)).arrayBuffer();
    return askWorker<string>(new Worker(new URL("./docx.worker.ts", import.meta.url), { type: "module" }), file, stop).catch((e: Error) => (bad(instead("Документ не разобрался:", e.message)), ""));
  }, [f]);
  if (error) return <Miss error={error} retry={retry} />;
  if (data === undefined) return <Wait pct={pct} />;
  if (!data) return <div className="fv-miss faint">В документе нет текста.</div>;
  const onLoad = () => {
    const doc = frame.current!.contentDocument!;
    adopt(doc);
    doc.addEventListener("click", (e) => {
      const a = (e.target as Element).closest("a");
      if (!a) return;
      e.preventDefault();
      const to = a.getAttribute("href") ?? "";
      if (to.startsWith("#")) doc.getElementById(to.slice(1))?.scrollIntoView();
      else if (/^https?:/i.test(to)) window.open(to, "_blank", "noopener,noreferrer");
    });
    frame.current!.focus({ preventScroll: true });
  };
  return <iframe ref={frame} className="fv-frame is-page" sandbox="allow-same-origin" title={f.name} srcDoc={`<!doctype html><meta charset="utf-8">${SHUT}<meta name="viewport" content="width=device-width"><style>${STYLE}</style>${data}`} onLoad={onLoad} />;
}
