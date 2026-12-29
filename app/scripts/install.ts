// npm run setup из app, его зовёт install.ps1: первая установка и обновление. Jarvis при этом закрыт, порт держит установщик.
// Пакеты и панель собираются в соседней папке, а рабочие меняются, только когда готово всё: оборванная сеть или сборка
// оставляет прежний Jarvis целым. Прежние пакеты и панель лежат рядом (node_modules.prev, web/dist-prev) до следующего раза.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { lockId, READY, removeTree, takeNextDependencies, versionOf } from "../core/dependencies.ts";
import { move, takeNextPanel } from "../core/panel-build.ts";

const app = path.dirname(import.meta.dirname);
const live = path.join(app, "node_modules"), next = `${live}.next`;
const dist = path.join(app, "web", "dist");
const stage = path.join(app, ".install");
const { version } = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")) as { version: string };
const was = versionOf(app);
const stop = (why: string): never => {
  const lines = [why, "Повторить: powershell -ExecutionPolicy Bypass -File install.ps1"];
  if (was) lines.splice(1, 0, "Прежние пакеты и панель на месте, настройки и память не тронуты.");
  if (was && was !== version) lines.push(`Вернуться на ${was}: git reset --keep v${was} — и запускай Jarvis как обычно.`);
  console.error(`\n${lines.join("\n")}`);
  process.exit(1);
};
const node = (what: string, ...args: string[]) => {
  try {
    execFileSync(process.execPath, args, { cwd: stage, stdio: "inherit" });
  } catch {
    stop(`${what}: причина выше.`);
  }
};

if (fs.existsSync(stage)) removeTree(stage); // осталась от прерванной установки
fs.mkdirSync(stage);
for (const name of fs.readdirSync(app)) {
  if (/^(node_modules|\.install|\.check-)/.test(name)) continue;
  fs.cpSync(path.join(app, name), path.join(stage, name), { recursive: true, filter: (f) => !/[\\/]web[\\/]dist(-\w+)?$/.test(f) });
}
console.log("Ставлю зависимости…");
node("Зависимости не установились", process.env.npm_execpath!, "ci", "--no-audit", "--no-fund", "--loglevel=notice");
console.log("Собираю панель…");
node("Панель не собралась", path.join("node_modules", "vite", "bin", "vite.js"), "build", "--logLevel", "error");

if (!fs.existsSync(live)) move(path.join(stage, "node_modules"), live);
else {
  if (fs.existsSync(next)) removeTree(next);
  move(path.join(stage, "node_modules"), next);
  fs.writeFileSync(path.join(next, READY), lockId(app));
  let problem = takeNextDependencies(app);
  // Первый вызов мог только закончить прошлую, прерванную замену
  if (!problem && fs.existsSync(next)) problem = takeNextDependencies(app);
  if (problem) stop(problem);
}
// Панель — последней: новая на прежних пакетах и прежнем ядре не заработала бы
if (fs.existsSync(`${dist}-next`)) removeTree(`${dist}-next`);
move(path.join(stage, "web", "dist"), `${dist}-next`);
const problem = takeNextPanel(dist);
if (problem) stop(problem);
removeTree(stage);
