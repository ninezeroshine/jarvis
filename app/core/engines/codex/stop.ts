import { execFile } from "node:child_process";
import { setTimeout as pause } from "node:timers/promises";
import { Machine, type RawProc } from "../../machine.ts";
import type { EngineRunInfo } from "../types.ts";
import type { CodexDeps } from "./program.ts";

/** PID после повторной выдачи не принадлежит прежнему дереву. Учитываем и детей уже вышедших процессов. */
export function remaining(tree: Map<number, number>, list: RawProc[], stoppedAt: number) {
  const live = new Map(list.map((row) => [row.pid, row.born]));
  for (const [parent, born] of tree) {
    for (const row of list) {
      if (row.ppid !== parent || !row.born || row.born < born || row.born > stoppedAt || tree.has(row.pid)) continue;
      const current = live.get(parent);
      if (current !== undefined && current !== born && row.born >= current) continue;
      tree.set(row.pid, row.born);
    }
  }
  return [...tree.keys()].filter((id) => live.has(id) && (!live.get(id) || live.get(id) === tree.get(id)));
}

/** До закрытия stdin: после выхода корня taskkill /T уже не найдёт детей. */
export async function stopTree(d: CodexDeps, pid: number, exited: () => boolean, gate?: EngineRunInfo["shutdown"], spawnedAt = 0): Promise<string | null> {
  if (d.killTree) {
    if (gate) gate.recheck = async () => exited() ? null : "Нет подтверждения выхода Codex.";
    d.killTree(pid);
    for (let i = 0; i < 100 && !exited(); i++) await pause(2);
    return exited() ? null : "Нет подтверждения выхода Codex.";
  }
  const { list } = await new Machine().snapshot();
  const root = list?.find((row) => row.pid === pid);
  const tree = new Map([[pid, root?.born ?? spawnedAt]]);
  if (list) remaining(tree, list, Date.now());
  // Код taskkill не описывает остаток дерева. В частности, один из детей мог уже завершиться.
  if (!exited()) {
    await new Promise<void>((resolve) => {
      execFile("taskkill.exe", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, timeout: 15000 }, () => resolve());
    });
  }
  const stoppedAt = Date.now();
  const verify = async () => {
    const snapshot = await new Machine().snapshot();
    if (!snapshot.list?.length) return "Не удалось проверить остановку Codex. Повтори отправку для новой проверки.";
    const left = remaining(tree, snapshot.list, stoppedAt);
    if (!exited() && !left.includes(pid)) left.push(pid);
    return left.length ? "Не удалось остановить дерево Codex. Остались процессы " + left.join(", ") : null;
  };
  const problem = await verify();
  if (gate && problem) gate.recheck = verify;
  return problem;
}
