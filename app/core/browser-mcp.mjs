// Браузер агентов для машины, где своего сервера chrome-devtools нет: программа Chrome с отдельным профилем и сервер
// chrome-devtools-mcp, подключённый к ней. Ядро запускает этот файл как MCP-сервер (BUILTIN_BROWSER в core/browser.ts).
// Профиль — отдельная настоящая папка Chrome-Agents, входы на сайты владелец делает в ней сам. Личный профиль сюда не
// подключать ни связкой, ни копией: куки Chrome привязаны к пути папки, и при открытии по другому пути он их стирает.
// Перед каждым вызовом инструмента обёртка проверяет порт; Chrome агентов закрыт — открывает его и ждёт порт. Обёрток
// бывает несколько сразу: Chrome запускает одна, под замком-папкой, остальные ждут порт.
// Переменные: CHROME_AGENT_PORT — порт отладки (9333); CHROME_AGENT_DATA — папка профиля; CHROME_AGENT_EXE — chrome.exe;
// CHROME_AGENT_MCP — файл запуска установленного chrome-devtools-mcp вместо npx.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

// Версия закреплена: по её исходникам сверены блок-лист адресов ядра и разбор вкладок (core/browser.ts)
const PACKAGE = "chrome-devtools-mcp@1.16.0";
const env = process.env;
const log = (m) => process.stderr.write(`[chrome-agent] ${m}\n`);
const stop = (m) => {
  log(m);
  process.exit(1);
};

const PORT = Number(env.CHROME_AGENT_PORT || 9333);
if (!Number.isInteger(PORT) || PORT < 1024 || PORT > 65535) stop("CHROME_AGENT_PORT — порт от 1024 до 65535");
const LOCAL = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
const DATA = path.resolve(env.CHROME_AGENT_DATA || path.join(LOCAL, "Google", "Chrome-Agents"));
const URL_BASE = `http://127.0.0.1:${PORT}`;
const LOCK = path.join(os.tmpdir(), `chrome-agent-${PORT}.lock`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Личный профиль Chrome: сама папка User Data, всё внутри неё и ссылка на неё. */
function personal(dir) {
  const own = path.join(LOCAL, "Google", "Chrome", "User Data").toLowerCase();
  let real = dir;
  try {
    real = fs.realpathSync(dir);
  } catch {
    // папки ещё нет: её создаст Chrome
  }
  return [dir, real].some((d) => `${d.toLowerCase()}${path.sep}`.startsWith(own + path.sep));
}
if (personal(DATA)) stop("папка профиля указывает на личный профиль Chrome: агенты его не открывают");

const chromeExe = () =>
  env.CHROME_AGENT_EXE ||
  [env.ProgramFiles, env["ProgramFiles(x86)"], LOCAL].filter(Boolean).map((d) => path.join(d, "Google", "Chrome", "Application", "chrome.exe")).find((f) => fs.existsSync(f));

async function up() {
  try {
    return (await fetch(`${URL_BASE}/json/version`, { signal: AbortSignal.timeout(1500) })).ok;
  } catch {
    return false;
  }
}

function takeLock() {
  try {
    fs.mkdirSync(LOCK);
    return true;
  } catch {
    try {
      // Замок старше минуты — от упавшей обёртки
      if (Date.now() - fs.statSync(LOCK).mtimeMs < 60e3) return false;
      fs.rmSync(LOCK, { recursive: true, force: true });
      fs.mkdirSync(LOCK);
      return true;
    } catch {
      return false;
    }
  }
}

async function ensureChrome() {
  if (await up()) return;
  const mine = takeLock();
  try {
    if (mine && !(await up())) {
      const exe = chromeExe();
      if (!exe) return log("Chrome не найден: установи его или укажи CHROME_AGENT_EXE");
      log(`открываю Chrome агентов: ${DATA}, порт ${PORT}`);
      spawn(exe, [`--user-data-dir=${DATA}`, `--remote-debugging-port=${PORT}`, "--remote-debugging-address=127.0.0.1", "--no-first-run", "--no-default-browser-check"], { detached: true, stdio: "ignore" })
        .on("error", (e) => log(`Chrome не запустился: ${e.message}`))
        .unref();
    }
    for (let i = 0; i < 90; i++) {
      if (await up()) return;
      await sleep(500);
    }
    log(`порт ${PORT} не открылся за 45 с: проверь, не занят ли он другой программой`);
  } finally {
    if (mine) fs.rmSync(LOCK, { recursive: true, force: true });
  }
}

const args = [`--browser-url=${URL_BASE}`, "--no-usage-statistics", ...process.argv.slice(2)];
// npx — файлом из поставки node, а не npx.cmd: у .cmd аргументы разбирает cmd.exe, и знаки шаблонов блок-листа сломались бы
const npx = path.join(path.dirname(process.execPath), "node_modules", "npm", "bin", "npx-cli.js");
if (!env.CHROME_AGENT_MCP && !fs.existsSync(npx)) stop(`не найден npx рядом с node (${npx}): укажи CHROME_AGENT_MCP`);
const child = spawn(process.execPath, env.CHROME_AGENT_MCP ? [env.CHROME_AGENT_MCP, ...args] : [npx, "-y", PACKAGE, ...args], { stdio: ["pipe", "inherit", "inherit"] });
child.on("error", (e) => stop(`сервер не запустился: ${e.message}`));
child.on("exit", (code) => process.exit(code ?? 1));
child.stdin.on("error", () => undefined);

// Строки протокола идут в сервер по порядку; вызов инструмента ждёт, пока Chrome откроет порт
let chain = Promise.resolve();
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const call = /"method"\s*:\s*"tools\/call"/.test(line);
  chain = chain
    .then(() => (call ? ensureChrome() : undefined))
    .catch((e) => log(String(e)))
    .then(() => void child.stdin.write(`${line}\n`));
});
rl.on("close", () => void chain.then(() => child.stdin.end()));
