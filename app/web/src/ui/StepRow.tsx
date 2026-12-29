// Строка шага — одна на живую ленту и историю сессии: клик по строке раскрывает вывод или правку, клик по имени файла
// открывает сам файл (lib/files.ts). От какой папки считать путь, говорит FileScope вокруг ленты.
import type { ReactNode } from "react";
import { openFile, useFileScope } from "../lib/files.ts";
import { diffLine } from "../lib/filetext.ts";
import type { StepDiff } from "../lib/types.ts";
import { DiffCount } from "./Diff.tsx";

export function StepRow({ className, head, target, plain, step, diff, open, onToggle, children }: {
  className: string;
  /** Значок и подпись. */
  head: ReactNode;
  target: string;
  /** target — слова, а не путь или команда. */
  plain?: boolean;
  step: { file?: string; line?: number };
  diff?: StepDiff;
  open: boolean;
  /** Нет — раскрывать нечего. */
  onToggle?: () => void;
  children?: ReactNode;
}) {
  const scope = useFileScope();
  const { file } = step;
  // Шаг без вывода не отключён, а только помечен: отключённая кнопка не берёт фокус, и меню с клавиатуры до неё не дотянется
  const toggle = { type: "button" as const, onClick: () => onToggle?.(), "aria-disabled": !onToggle || undefined, "aria-expanded": onToggle ? open : undefined };
  const tail = (
    <>
      {diff && <DiffCount diff={diff} />}
      {children}
    </>
  );
  if (!file)
    return (
      <button {...toggle} className={className}>
        {head}
        {target && <span className={plain ? "clip faint" : "mono clip faint"}>{target}</span>}
        {tail}
      </button>
    );
  // Кнопка в кнопке недопустима: раскрытие занимает всю строку подложкой, имя файла лежит поверх неё
  return (
    <div className={`${className} has-file`}>
      <button {...toggle} className="step-toggle">
        {head}
      </button>
      <button type="button" className="step-file mono clip" title={file} aria-label={`Открыть файл ${target}`} onClick={() => openFile(file, { scope, line: step.line ?? diffLine(diff?.text) })}>
        {target}
      </button>
      {tail}
    </div>
  );
}
