// Claude уточняет список у живого процесса. Для спящего есть точки и последовательность снимков ядра.
// Записывает ChangesDesk одной операцией. Вызов SDK без dryRun обошёл бы защиту и отмену.
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { placeProblem } from "./change-place.ts";
import { onDisk, same, type Changes, type ReturnRec, type Saved } from "./changes.ts";
import { fail } from "./errors.ts";
import { placeKey } from "./paths.ts";
import type { Run } from "./runner.ts";

export const noPoint = "Нет точки возврата. У старых запусков и сообщений посреди хода её может не быть. Открой «Изменения».";

export function rewindPlan(r: Run, s: Saved, changes: Changes, uuid: string, roots: string[], paths?: string[]) {
  const pos = s.points?.[uuid];
  if (pos === undefined) throw fail(noPoint, 409);
  const stepsByKey = new Map<string, NonNullable<Saved["edits"]>>();
  const candidates = new Set(paths?.map(file => path.resolve(r.cwd, file)));
  for (const edit of (s.edits ?? []).slice(pos)) {
    const steps = stepsByKey.get(edit.key) ?? [];
    steps.push(edit);
    stepsByKey.set(edit.key, steps);
    // В списке Claude могут отсутствовать записи самого Jarvis и закрытые пути.
    if (!paths || edit.operation || edit.closed)
      candidates.add(edit.closed?.path ?? s.files.find(f => f.key === edit.key)?.path ?? edit.key);
  }
  const keys = new Set<string>();
  const rows: { name: string; action: string; skip?: boolean }[] = [];
  const entries = [...candidates].flatMap(file => {
    const full = path.resolve(r.cwd, file);
    const key = placeKey(full);
    const name = path.relative(r.cwd, full).replaceAll("\\", "/");
    const skip = (why: string) => {
      rows.push({ name, action: "Не вернётся: " + why, skip: true });
      return [];
    };
    const blocked = placeProblem(full, roots);
    if (blocked) return skip(blocked.why);
    if (keys.has(key)) return [];
    keys.add(key);
    const steps = stepsByKey.get(key) ?? [];
    if (steps.length && steps.every(e => e.sub)) return [];
    const f = s.files.find(x => x.key === key);
    const first = steps[0];
    const last = steps.at(-1);
    if (!first || !last || !f || f.from || f.parts.length !== 1 || f.parts[0]!.loose ||
        steps.some((e, i) => e.sub || e.closed || e.loose || (i > 0 && !same(steps[i - 1]!.after, e.before))))
      return skip("Нельзя отделить правки исполнителя от других изменений.");
    const bad = placeProblem(f.path, roots, key);
    if (bad) return skip(bad.why);
    const disk = onDisk(f.path);
    if (!disk || !same(disk.ref, last.after) || !same(f.parts[0]!.after, last.after))
      return skip("Файл изменён после правки. Возврат затёр бы чужую работу.");
    for (const ref of [first.before, last.after])
      if (ref && (ref.lost || !changes.bytes(r.id, ref))) return skip("Нет снимка для возврата или отмены.");
    if (same(first.before, last.after)) return [];
    const next = { ...f, parts: [{ before: f.parts[0]!.before, after: first.before }] };
    rows.push({ name, action: !first.before ? "Удалить созданный файл" : !last.after ? "Восстановить файл" : "Вернуть прежнюю версию" });
    return [{
      pair: { was: f, now: next },
      file: { path: f.path, key, was: last.after, now: first.before },
    }];
  });
  const files = entries.map(e => e.file);
  const stamp = createHash("sha256").update(JSON.stringify([r.id, r.sessionId, uuid, s.edits?.length, s.returns, !!paths, rows, files])).digest("hex");
  const rec: ReturnRec | null = entries.length ? {
    id: randomUUID(), at: Date.now(), label: `К реплике · файлов ${entries.length}`, files,
    ...entries[0]!.pair, batch: entries.slice(1).map(e => e.pair),
  } : null;
  return { stamp, rows, rec };
}
