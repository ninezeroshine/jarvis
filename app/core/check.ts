// Запускаемые проверки ядра без фреймворка. Темы лежат в core/checks/, общие заготовки и счётчик — core/checks/kit.ts.
//   node core/check.ts                  — все темы, четырьмя процессами рядом (входит в npm run check)
//   node core/check.ts worker talk      — только названные темы, здесь же, с полным выводом и без повтора
// Какой риск держит каждая тема — docs/checks-risks.md. Новая тема — импорт и имя в самой короткой дорожке LANES: дорожки держат примерно равное время.
import "./checks/env.ts";
import { fork } from "node:child_process";
import { count } from "./checks/kit.ts";
import { start } from "./checks/start.ts";
import { keys } from "./checks/keys.ts";
import { secrets } from "./checks/secrets.ts";
import { httpRoutes } from "./checks/http.ts";
import { remote } from "./checks/remote.ts";
import { tunnel } from "./checks/tunnel.ts";
import { push } from "./checks/push.ts";
import { viewer } from "./checks/viewer.ts";
import { access } from "./checks/access.ts";
import { commands } from "./checks/commands.ts";
import { commandsGrants } from "./checks/commands-grants.ts";
import { cleanup } from "./checks/cleanup.ts";
import { owned } from "./checks/owned.ts";
import { browser } from "./checks/browser.ts";
import { enginePolicy } from "./checks/engine-policy.ts";
import { arsenal } from "./checks/arsenal.ts";
import { roles } from "./checks/roles.ts";
import { worker } from "./checks/worker.ts";
import { codexRun } from "./checks/codex-run.ts";
import { gemini } from "./checks/gemini.ts";
import { neon } from "./checks/neon.ts";
import { processes } from "./checks/processes.ts";
import { claim } from "./checks/claim.ts";
import { taskReliability } from "./checks/task-reliability.ts";
import { changesSafety } from "./checks/changes-safety.ts";
import { actions } from "./checks/actions.ts";
import { talk } from "./checks/talk.ts";
import { answers } from "./checks/answers.ts";
import { reports } from "./checks/reports.ts";
import { turns } from "./checks/turns.ts";
import { flow } from "./checks/flow.ts";
import { helpers } from "./checks/helpers.ts";
import { alarms } from "./checks/alarms.ts";
import { calls } from "./checks/calls.ts";
import { saved } from "./checks/saved.ts";
import { verdicts } from "./checks/verdicts.ts";
import { checkDeliveryAck } from "./checks/delivery-ack.ts";
import { memory } from "./checks/memory.ts";
import { notes } from "./checks/notes.ts";
import { limits } from "./checks/limits.ts";
import { quota } from "./checks/quota.ts";
import { checkAdmission } from "./checks/admission.ts";
import { long } from "./checks/long.ts";
import { basics } from "./checks/basics.ts";
import { markdown } from "./checks/markdown.ts";
import { docs } from "./checks/docs.ts";

const LANES: Record<string, () => unknown>[] = [
  { cleanup, start, basics, markdown, docs, viewer, roles, arsenal, secrets, notes, neon, push },
  { turns, reports, saved, calls, verdicts, "changes-safety": changesSafety, commands, "engine-policy": enginePolicy, http: httpRoutes, memory, long },
  { keys, admission: checkAdmission, worker, talk, "task-reliability": taskReliability, owned, "commands-grants": commandsGrants, quota, helpers, alarms },
  { "codex-run": codexRun, gemini, "delivery-ack": checkDeliveryAck, answers, flow, limits, access, browser, actions, claim, processes, remote, tunnel },
];
const TOPICS = Object.assign({}, ...LANES) as Record<string, () => unknown>;

/** Процесс с темами по порядку: вывод копится и показывается только при сбое. done — сколько проверок в каждой пройденной теме. */
function run(names: string[]): Promise<{ done: Map<string, number>; out: string; good: boolean }> {
  return new Promise((resolve, reject) => {
    const child = fork(import.meta.filename, names, { stdio: ["ignore", "pipe", "pipe", "ipc"] });
    let out = "";
    const done = new Map<string, number>();
    for (const s of [child.stdout, child.stderr]) s?.setEncoding("utf8").on("data", (t: string) => void (out += t));
    child.on("message", (m) => void done.set(...(m as [string, number])));
    child.on("error", reject);
    child.on("close", (code) => resolve({ done, out, good: code === 0 && done.size === names.length }));
  });
}

/**
 * Дорожка тем. Сорвалась тема — она и остаток дорожки идут ещё раз, и об этом говорит строка: часть проверок живёт на настоящих
 * таймерах в десятки миллисекунд, и на занятой машине они срываются без ошибки в коде. Второй срыв той же темы — сбой.
 * ponytail: повтор вместо подменных часов; тема стала срываться часто — ей нужны mock.timers из node:test.
 */
async function lane(names: string[]): Promise<number> {
  let total = 0;
  let again = "";
  for (let left = names; left.length; ) {
    const { done, out, good } = await run(left);
    for (const n of done.values()) total += n;
    left = left.slice(done.size);
    if (good) break;
    const topic = left[0] ?? names.at(-1)!;
    if (topic === again || !left.length) throw new Error(out.slice(-6000));
    again = topic;
    console.log(`повтор темы ${topic}: ${/^\w*Error.*$/m.exec(out)?.[0].slice(0, 120) ?? "процесс вышел раньше срока"} (${/checks\/(?!kit)[\w-]+\.ts:\d+/.exec(out)?.[0] ?? "место не названо"})`);
  }
  return total;
}

const asked = process.argv.slice(2);
const unknown = asked.filter((n) => !TOPICS[n]);
if (unknown.length) {
  console.error(`Нет такой темы: ${unknown.join(", ")}. Есть: ${Object.keys(TOPICS).join(", ")}`);
  process.exit(1);
}
if (asked.length) {
  for (const n of asked) {
    const was = count();
    await TOPICS[n]!();
    await new Promise<void>((next) => (process.send ? process.send([n, count() - was], () => next()) : next()));
  }
  // Выход явный: запасной таймер остановки команд проекта (12 секунд) держал бы процесс впустую
  process.stdout.write(`ядро: ${count()} проверок прошли\n`, () => process.exit());
} else {
  const done = await Promise.allSettled(LANES.map((l) => lane(Object.keys(l))));
  const failed = done.filter((d) => d.status === "rejected");
  for (const f of failed) console.error(String((f.reason as Error).message));
  if (failed.length) process.exit(1);
  console.log(`ядро: ${done.reduce((sum, d) => sum + (d.status === "fulfilled" ? d.value : 0), 0)} проверок прошли`);
}
