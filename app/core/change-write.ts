// Запись возврата и его отмены в файлы владельца. Новое содержимое готовится временным файлом рядом, файл сверяется вплотную к
// замене, замена — переименованием: читатель видит прежний файл или новый целиком. Пока операция идёт, её описание лежит в
// журнале запуска (op.json). Оборванную ядро не доводит и не откатывает: оно только смотрит, чем кончилось, а повторить или
// нет, решает владелец.
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { placeProblem } from "./change-place.ts";
import { onDisk, same, type Ref, type ReturnRec } from "./changes.ts";
import { fail } from "./errors.ts";
import { whenFree } from "./files.ts";

export interface Step {
  path: string;
  /** Настоящий путь файла на момент снимка: папку с тех пор могли подменить. */
  key: string;
  tmp: string;
  was: Ref;
  now: Ref;
}
export interface Op {
  v: 1;
  kind: "return" | "undo";
  rec: ReturnRec;
  steps: Step[];
}
/** Файл против операции: уже такой, каким она его делает; прежний; какой-то ещё. */
export type State = { path: string; at: "made" | "kept" | "changed" };
/** half — у переименования два файла, и записан только один. */
export type Outcome = "done" | "none" | "changed" | "half";

const TMP = /^\..+\.jarvis-[0-9a-f]{8}\.tmp$/;

export const stepsOf = (files: ReturnRec["files"]): Step[] => {
  const mark = randomUUID().slice(0, 8);
  return files.filter((f) => !same(f.was, f.now)).map((f) => ({ ...f, tmp: path.join(path.dirname(f.path), `.${path.basename(f.path)}.jarvis-${mark}.tmp`) }));
};

function guard(s: Step, roots: readonly string[]) {
  const bad = placeProblem(s.path, roots, s.key);
  if (bad) throw fail(`${path.basename(s.path)}: ${bad.why}`, 409);
}

/** Положить новое содержимое рядом с файлом. Имя обязано быть свободным: чужой файл или ссылка под ним не перезаписываются. */
export function stage(s: Step, body: Buffer | null, roots: readonly string[]) {
  if (!s.now) return;
  if (!body) throw fail("Нужный вид файла в журнале правок не сохранился.", 409);
  guard(s, roots);
  fs.mkdirSync(path.dirname(s.path), { recursive: true });
  const mode = fs.statSync(s.path, { throwIfNoEntry: false })?.mode;
  fs.writeFileSync(s.tmp, body, { flag: "wx", flush: true, ...(mode === undefined ? {} : { mode }) });
}

/** Заменить файл. Путь и содержимое сверяются в каждой попытке: пока файл был занят, его могли сохранить заново. */
export function apply(s: Step, roots: readonly string[]) {
  whenFree(() => {
    guard(s, roots);
    const disk = onDisk(s.path);
    if (!disk || !same(disk.ref, s.was)) throw fail("Файл за это время изменился. Посмотри ещё раз, что вернётся.", 409);
    if (s.now) fs.renameSync(s.tmp, s.path);
    else fs.rmSync(s.path);
  });
}

/** Чем кончилась оборванная операция — по содержимому файлов. Только чтение. */
export function look(steps: readonly Step[], roots: readonly string[]): State[] {
  return steps.map((s) => {
    const ref = placeProblem(s.path, roots, s.key) ? undefined : onDisk(s.path)?.ref;
    return { path: s.path, at: ref === undefined ? "changed" : same(ref, s.now) ? "made" : same(ref, s.was) ? "kept" : "changed" };
  });
}

export function outcomeOf(states: readonly State[]): Outcome {
  if (states.every((s) => s.at === "made")) return "done";
  if (states.some((s) => s.at === "made")) return "half";
  return states.some((s) => s.at === "changed") ? "changed" : "none";
}

/** Убрать свои временные файлы — и только их: обычный файл с нашим именем в проверенной папке. */
export function sweepSteps(steps: readonly Step[], roots: readonly string[]) {
  for (const s of steps) {
    if (!s.now || !TMP.test(path.basename(s.tmp)) || path.dirname(s.tmp) !== path.dirname(s.path) || placeProblem(s.path, roots, s.key)) continue;
    if (fs.lstatSync(s.tmp, { throwIfNoEntry: false })?.isFile()) whenFree(() => fs.rmSync(s.tmp, { force: true }));
  }
}
