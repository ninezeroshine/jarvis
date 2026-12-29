// Замечания к строкам изменений: где строка стоит сейчас и каким сообщением замечания уходят исполнителю. Чистые функции
// без браузера.
import type { ChangesView, FileChange, HunkLine, HunkView } from "../../../core/changes-types.ts";

export interface Remark {
  id: string;
  /** Файл, как его называет список изменений. */
  path: string;
  /** Строки, к которым оно относится, со знаками диффа. */
  code: string;
  /** Место, где его поставили: первая строка («+12», «-8», « 30») и номера для сообщения. */
  start: string;
  where: string;
  text: string;
  /** Открытый редактор: ещё не подтверждённый текст. Хранится тоже — переход на другую страницу его не теряет. */
  draft?: string;
}

/** Предел сообщения владельца в ядре (MESSAGE_MAX в core/control.ts). */
export const MESSAGE_LIMIT = 20_000;

export const said = (r: Remark) => (r.draft ?? r.text).trim();
export const codeOf = (lines: readonly HunkLine[]) => lines.map((l) => l.op + l.text).join("\n");
const mark = (l: HunkLine) => `${l.op}${l.op === "-" ? (l.old ?? "") : (l.now ?? "")}`;

/** Строки, которую оставил исполнитель, в нынешнем файле уже нет. */
export const goneOf = (l: HunkLine): boolean => l.op !== "-" && l.at === null;

/** Номер строки в нынешнем файле, у исчезнувшей его нет; у удалённой — номер в прежнем. */
export const numberOf = (l: HunkLine): number | undefined => (l.op === "-" ? l.old : goneOf(l) ? undefined : (l.at ?? l.now));

/** «строки 10–12»; только удалённые — «удалённая строка 8». Есть исчезнувшие — номера те, что были сразу после правки. */
function whereOf(lines: readonly HunkLine[]): string {
  const live = lines.filter((l) => l.op !== "-");
  const past = lines.some(goneOf);
  const nums = (live.length ? live : lines).map((l) => (past ? l.now : numberOf(l))).filter((n): n is number => n !== undefined);
  if (!nums.length) return lines.length > 1 ? "несколько строк" : "строка без номера";
  const [a, b] = [Math.min(...nums), Math.max(...nums)];
  if (live.length) return a === b ? `строка ${a}` : `строки ${a}–${b}`;
  return a === b ? `удалённая строка ${a}` : `удалённые строки ${a}–${b}`;
}

export const newRemark = (id: string, file: FileChange, h: HunkView, from: number, to: number): Remark => {
  const lines = h.lines.slice(from, to + 1);
  return { id, path: file.path, code: codeOf(lines), start: mark(lines[0]!), where: whereOf(lines), text: "", draft: "" };
};

export interface Spot {
  hunk: HunkView;
  from: number;
  to: number;
}

/**
 * Где эти строки сейчас. Исполнитель мог сдвинуть их новой правкой: сначала прежнее место, потом единственное совпадение по
 * тексту. Нет или их несколько — null: замечание остаётся под именем файла.
 */
export function spotOf(r: Remark, file: FileChange | undefined): Spot | null {
  if (!file) return null;
  const want = r.code.split("\n");
  const found: Spot[] = [];
  for (const hunk of file.hunks)
    for (let i = 0; i + want.length <= hunk.lines.length; i++) {
      if (!want.every((w, k) => hunk.lines[i + k]!.op + hunk.lines[i + k]!.text === w)) continue;
      const spot = { hunk, from: i, to: i + want.length - 1 };
      if (mark(hunk.lines[i]!) === r.start) return spot;
      found.push(spot);
    }
  return found.length === 1 ? found[0]! : null;
}

/** Место замечания словами; gone — этих строк (или части) в файле уже нет, и номера говорят о прошлом. */
export function placeOf(r: Remark, spot: Spot | null): { where: string; gone: boolean } {
  if (!spot) return { where: r.where, gone: true };
  const lines = spot.hunk.lines.slice(spot.from, spot.to + 1);
  return { where: whereOf(lines), gone: lines.some(goneOf) };
}

/** То же для сообщения исполнителю: исчезнувшая строка не выдаётся за нынешнюю. */
function told(r: Remark, spot: Spot | null): string {
  const { where, gone } = placeOf(r, spot);
  const many = r.code.includes("\n");
  if (gone) return `${many ? "этих строк в таком виде" : "этой строки"} больше нет, было так (${where})`;
  // Диффы команд и старых работ с нынешним файлом не сверялись
  const loose = spot!.hunk.lines.slice(spot!.from, spot!.to + 1).some((l) => l.op !== "-" && l.at === undefined);
  return loose ? `${where} (${many ? "номера" : "номер"} на момент правки)` : where;
}

/** Ограда кода длиннее любой такой же внутри него. */
const fence = (code: string) => "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));

function clip(code: string, max: number): string {
  const lines = code.split("\n").map((l) => (l.length > 400 ? `${l.slice(0, 400)}…` : l));
  if (lines.length <= max) return lines.join("\n");
  const head = Math.ceil(max / 2);
  return [...lines.slice(0, head), `… ещё ${lines.length - max} строк …`, ...lines.slice(lines.length - (max - head))].join("\n");
}

/**
 * Одно сообщение со всеми замечаниями. Длинные куски кода укорачиваются, когда сообщение не влезает в предел ядра; сами
 * замечания не режутся никогда. null — не влезают даже они.
 */
export function remarksMessage(list: readonly Remark[], view: Pick<ChangesView, "files"> | null): string | null {
  const ready = list.filter(said);
  for (const max of [Infinity, 40, 12, 4]) {
    const parts = ready.map((r, i) => {
      const spot = spotOf(r, view?.files.find((f) => f.path === r.path));
      const f = fence(r.code);
      return `${i + 1}. ${r.path}, ${told(r, spot)}\n${f}diff\n${clip(r.code, max)}\n${f}\n${said(r)}`;
    });
    const text = `Замечания к твоим изменениям: ${ready.length}. Номера строк — по нынешнему файлу, если не сказано иное; «+» и «-» в коде — знаки диффа. Исправь по каждому и в ответе пройди по номерам.\n\n${parts.join("\n\n")}`;
    if (text.length <= MESSAGE_LIMIT) return text;
  }
  return null;
}
