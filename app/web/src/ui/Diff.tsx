// «Было — стало»: строки диффа и счёт +/−. Общие для шага ленты, карточки разрешения, черновика и истории сессии.
import { Loader2 } from "lucide-react";
import { memo, useState } from "react";
import type { StepDetail, StepDiff } from "../lib/types.ts";
import { fetchStep } from "../lib/control.ts";
import { diffWords } from "../lib/feed.ts";
import { openFile, useFileScope } from "../lib/files.ts";
import { hunkLine } from "../lib/filetext.ts";
import { href } from "../lib/router.ts";

/** opens — заголовок куска «@@» открывает файл на этой правке. Чей кусок: file, а у правки нескольких файлов — заголовок «=== путь». */
export const Diff = memo(function Diff({ text, file: own, opens }: { text: string; file?: string; opens?: boolean }) {
  const scope = useFileScope();
  // Заголовки файла (---, +++) бывают только до первого «@@»: дальше такая строка — сама правка
  let body = false;
  let target = own;
  const lines = text.split("\n");
  return (
    <pre className="draft-diff mono">
      {lines.map((line, i) => {
        const hunk = line.startsWith("@@");
        const file = line.startsWith("=== ") || line.startsWith("--- a/") || line === "--- /dev/null";
        body = hunk || (body && !file);
        if (line.startsWith("=== ")) target = line.slice(4);
        if (hunk && opens && target) {
          const [path, at] = [target, hunkLine(lines, i)];
          return (
            <button key={i} type="button" className="dl-hunk dl-open" aria-label={at ? `Открыть файл на строке ${at}` : "Открыть файл"} onClick={() => openFile(path, { scope, line: at })}>
              {line} <span className="dl-go">открыть файл</span>
            </button>
          );
        }
        const head = file || (!body && (line.startsWith("+++") || line.startsWith("---")));
        const tone = head ? "dl-head" : hunk ? "dl-hunk" : line.startsWith("+") ? "dl-add" : line.startsWith("-") ? "dl-del" : "";
        return (
          <span key={i} className={tone}>
            {line || " "}
          </span>
        );
      })}
    </pre>
  );
});

export function DiffCount({ diff }: { diff: StepDiff }) {
  return (
    <span className="diff-count num" role="img" aria-label={diffWords(diff)}>
      {diff.add > 0 && <span className="draft-plus">+{diff.add}</span>}
      {diff.del > 0 && <span className="draft-minus">−{diff.del}</span>}
    </span>
  );
}

/** Дифф шага. Обрезанный или убранный из журнала дочитывается у ядра из транскрипта по кнопке. */
export function StepDiffView({ diff, file, runId, stepId }: { diff: StepDiff; file?: string; runId?: string; stepId?: string }) {
  const [full, setFull] = useState<StepDetail | null>(null);
  const [state, setState] = useState<"idle" | "busy" | "error">("idle");
  const text = full?.diff?.text ?? diff.text;
  const more = diff.cut && !full?.diff;
  const load = () => {
    if (!runId || !stepId || state === "busy") return;
    setState("busy");
    fetchStep(runId, stepId).then(
      (v) => (setFull(v), setState("idle")),
      () => setState("error"),
    );
  };
  return (
    <div className="th-diff">
      {text && <Diff text={text} file={file} opens />}
      {more &&
        (runId && stepId && !full ? (
          <button type="button" className="th-preview-more" onClick={load} aria-busy={state === "busy"}>
            {state === "busy" && <Loader2 size={13} className="spin" />}
            {state === "error" ? "Ядро не ответило · повторить" : text ? "Показать правку целиком" : "Показать правку"}
          </button>
        ) : (
          <span className="faint th-diff-cut">{full ? (full.why ?? "Правки в транскрипте сессии нет.") : "Показано начало правки"}</span>
        ))}
      {runId && (
        <a className="link faint th-diff-cut" href={href.changes(runId)}>
          Замечания и возврат — в «Изменениях»
        </a>
      )}
      {full?.diff?.cut && <span className="faint th-diff-cut">Правка длиннее {Math.round((full.diff.text?.length ?? 0) / 1000)} тыс. знаков: показано начало</span>}
    </div>
  );
}
