// npm run deps:next из app. npm ci работает только в новой папке.
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { lockId, READY, removeTree } from "../core/dependencies.ts";

const app = path.dirname(import.meta.dirname);
const next = path.join(app, "node_modules.next");
if (fs.existsSync(next)) throw Error("node_modules.next уже существует. Проверь предыдущую подготовку.");
// Рядом, а не во временной папке: на другой диск готовую папку не переименовать
const stage = fs.mkdtempSync(path.join(app, ".install-"));
try {
  // .npmrc — откуда брать пакеты: свой источник из настроек npm этого компьютера сюда не годится
  for (const name of ["package.json", "package-lock.json", ".npmrc"]) fs.copyFileSync(path.join(app, name), path.join(stage, name));
  const id = lockId(stage);
  execFileSync(process.execPath, [process.env.npm_execpath!, "ci", "--no-audit", "--no-fund"], { cwd: stage, stdio: "inherit" });
  if (lockId(app) !== id) throw Error("Во время установки изменился package-lock.json");
  fs.renameSync(path.join(stage, "node_modules"), next);
  fs.writeFileSync(path.join(next, READY), id, { flag: "wx" });
  console.log("Зависимости готовы к перезапуску ядра", id);
} finally {
  removeTree(stage);
}
