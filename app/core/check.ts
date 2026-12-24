// Запускаемые проверки ядра без фреймворка. Темы лежат в core/checks/, общие заготовки и счётчик — core/checks/kit.ts.
//   node core/check.ts                  — все темы, четырьмя процессами рядом (входит в npm run check)
//   node core/check.ts engines leads    — только названные темы, здесь же, с полным выводом и без повтора
// Новая тема — импорт и имя в самой короткой дорожке LANES: дорожки держат примерно равное время.
import "./checks/env.ts";
import { fork } from "node:child_process";
import { count } from "./checks/kit.ts";
import { checkAdmission } from "./checks/admission.ts";
import { checkDeliveryAck } from "./checks/delivery-ack.ts";
import { taskReliability } from "./checks/task-reliability.ts";
import { checkTaskState } from "./checks/task-state.ts";
import { basics } from "./checks/basics.ts";
import { commands } from "./checks/commands.ts";
import { workersProtocol } from "./checks/workers-protocol.ts";
import { units } from "./checks/units.ts";
import { workers } from "./checks/workers.ts";
import { panelTasks } from "./checks/panel-tasks.ts";
import { workersDelivery } from "./checks/workers-delivery.ts";
import { commandsGrants } from "./checks/commands-grants.ts";
import { security } from "./checks/security.ts";
import { consultants } from "./checks/consultants.ts";
import { limitsEffort } from "./checks/limits-effort.ts";
import { browser } from "./checks/browser.ts";
import { limitsUsage } from "./checks/limits-usage.ts";
import { panelSurvey } from "./checks/panel-survey.ts";
import { panel } from "./checks/panel.ts";
import { panelSettings } from "./checks/panel-settings.ts";
import { engines } from "./checks/engines.ts";
import { engineService } from "./checks/engine-service.ts";
import { codexEngine } from "./checks/codex.ts";
import { equalEngines } from "./checks/equal-engines.ts";
import { codexSession } from "./checks/codex-session.ts";
import { leads } from "./checks/leads.ts";
import { leadsProjects } from "./checks/leads-projects.ts";
import { tiers } from "./checks/tiers.ts";
import { docs } from "./checks/docs.ts";
import { diskWrites } from "./checks/disk-writes.ts";
import { owned } from "./checks/owned.ts";
import { machine } from "./checks/machine.ts";
import { resources } from "./checks/resources.ts";
import { access } from "./checks/access.ts";
import { quota } from "./checks/quota.ts";
import { claim } from "./checks/claim.ts";
import { fallbacks } from "./checks/fallbacks.ts";
import { alarms } from "./checks/alarms.ts";
import { roles } from "./checks/roles.ts";
import { roleDesk } from "./checks/role-desk.ts";
import { roleView } from "./checks/role-view.ts";
import { oneSubscription } from "./checks/one-subscription.ts";
import { updates } from "./checks/updates.ts";
import { coreData } from "./checks/core-data.ts";
import { lifecycle } from "./checks/lifecycle.ts";
import { models } from "./checks/models.ts";
import { refusals } from "./checks/refusals.ts";
import { turns } from "./checks/turns.ts";
import { arsenal } from "./checks/arsenal.ts";
import { httpRoutes } from "./checks/http.ts";
import { folders } from "./checks/folders.ts";

const LANES: Record<string, () => unknown>[] = [
  { security, "task-reliability": taskReliability, "panel-tasks": panelTasks, basics, "disk-writes": diskWrites, commands, units, docs, "core-data": coreData },
  { engines, admission: checkAdmission, "commands-grants": commandsGrants, resources, "task-state": checkTaskState, alarms, owned, browser, "limits-usage": limitsUsage, panel, "panel-settings": panelSettings },
  { "codex-session": codexSession, workers, "delivery-ack": checkDeliveryAck, quota, tiers, claim, roles, "role-desk": roleDesk, "role-view": roleView, models, updates, "workers-protocol": workersProtocol, "equal-engines": equalEngines, "limits-effort": limitsEffort, folders },
  { "workers-delivery": workersDelivery, leads, consultants, "panel-survey": panelSurvey, "leads-projects": leadsProjects, access, codex: codexEngine, fallbacks, machine, lifecycle, turns, arsenal, refusals, http: httpRoutes, "engine-service": engineService, "one-subscription": oneSubscription },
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
    process.send?.([n, count() - was]);
  }
  console.log(`ядро: ${count()} проверок прошли`);
} else {
  const done = await Promise.allSettled(LANES.map((l) => lane(Object.keys(l))));
  const failed = done.filter((d) => d.status === "rejected");
  for (const f of failed) console.error(String((f.reason as Error).message));
  if (failed.length) process.exit(1);
  console.log(`ядро: ${done.reduce((sum, d) => sum + (d.status === "fulfilled" ? d.value : 0), 0)} проверок прошли`);
}
