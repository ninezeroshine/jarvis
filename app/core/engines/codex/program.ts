// Программа Codex CLI: как ядро находит её родной файл, готовит свой профиль и поднимает сервер протокола.
// Про сообщения протокола этот файл не знает (rpc.ts), про смысл ответов — тоже (index.ts, limits.ts).
//
// Сверено живыми служебными вызовами 2026-12-12 (codex-cli 0.153.2, пустой профиль, модель не вызывалась; повторено на 0.177.3):
// - `codex app-server --listen stdio://` говорит JSON-RPC по строке на сообщение; поле "jsonrpc" в запросе терпит,
//   в ответах его нет; ответы приходят не по порядку запросов; конец ввода — процесс выходит с кодом 0;
// - `--strict-config` отвергает незнакомый ключ config.toml и не даёт процессу стартовать (код 1, ключ в stderr);
// - в профиле во временной папке программа отказывается класть свои вспомогательные файлы — профиль лежит вне неё.
import { spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { cliEnv } from "../../env.ts";
import type { ToolPipe } from "../../tools/pipe.ts";
import type { Tier } from "../tiers.ts";

export interface CodexDeps {
  minEffort?: () => string | undefined;
  /** Подмена генератора схемы в проверках. */
  methods?: () => Promise<string[]>;
  /** Подмены для проверок: настоящий codex.exe из core/check.ts не запускается. */
  spawn?: (file: string, args: string[], options: SpawnOptions) => ChildProcess;
  killTree?: (pid: number) => void;
  /** Окружение, из которого строится окружение программы. По умолчанию — белый список ядра (cliEnv). */
  env?: () => Record<string, string>;
  /** Профиль программы (CODEX_HOME). По умолчанию ~/.jarvis/engines/codex. */
  home?: () => string;
  /** Сколько держать служебный процесс без дела. Подмена в проверках. */
  idleMs?: number;
  /** Сколько ждать входа владельца в браузере. Подмена в проверках. */
  loginWaitMs?: number;
  /** Сколько сессия ждёт конца хода после turn/interrupt, прежде чем закрыть его сама. Подмена в проверках. */
  cancelWaitMs?: number;
  /** Назначение уровней, которое выбрал владелец (Settings.engineTiers.codex); нет — умолчание реестра. */
  tiers?: () => Partial<Record<Tier, string | null>> | undefined;
  /** Канал инструментов ядра (core/tools/pipe.ts). Подмена в проверках; по умолчанию — общий канал процесса ядра. */
  pipe?: ToolPipe;
}

/** Где npm кладёт родной файл программы рядом со своей обёрткой codex.cmd: вложенный пакет и поднятый наверх. */
const NATIVE = ["node_modules", "@openai", "codex-win32-x64", "vendor", "x86_64-pc-windows-msvc", "bin", "codex.exe"];
const NATIVE_PATHS = [path.join("node_modules", "@openai", "codex", ...NATIVE), path.join(...NATIVE)];

/**
 * Родной codex.exe из пакета @openai/codex-win32-x64. Обёртка codex.cmd не берётся: под ней командный процессор и
 * node, снятие дерева и конец ввода шли бы через два лишних процесса. Ищется рядом с каждой папкой PATH, где лежит
 * обёртка npm, — так же, как её нашёл бы владелец в консоли. null — программы нет.
 * ponytail: только Windows x64, как у владельца; другая платформа — свой пакет codex-<платформа>, путь по образцу.
 */
export function codexExe(env: Record<string, string>): string | null {
  if (process.platform !== "win32") return null;
  for (const dir of (env.PATH ?? "").split(path.delimiter).filter(Boolean)) {
    if (!isFile(path.join(dir, "codex.cmd"))) continue;
    for (const rel of NATIVE_PATHS) {
      const file = path.join(dir, rel);
      if (isFile(file)) return file;
    }
  }
  return null;
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Профиль программы Jarvis: свой вход, свой config.toml. Движок не использует личный ~/.codex. Журналы владельца отдельно читает history-codex.ts. */
export function codexHome(d: CodexDeps): string {
  return d.home?.() ?? path.join(baseEnv(d).USERPROFILE || os.homedir(), ".jarvis", "engines", "codex");
}

const baseEnv = (d: CodexDeps) => (d.env ? d.env() : cliEnv());

/**
 * Окружение программы: белый список ядра плюс CODEX_HOME. Любая OPENAI_* и CODEX_* из источника вычеркнута и тогда,
 * когда источник подменён: с OPENAI_API_KEY программа ушла бы с подписки на платный ключ, CODEX_* меняют профиль и поведение.
 */
export function codexEnv(d: CodexDeps, home: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(baseEnv(d))) if (!/^(OPENAI_|CODEX_)/i.test(k)) env[k] = v;
  return { ...env, CODEX_HOME: home };
}

/**
 * config.toml профиля. Поставщик — встроенный OpenAI, вход — только ChatGPT: ключ API программа в этом профиле не
 * примет. Файл целиком принадлежит Jarvis и пишется заново перед каждым стартом; ключи сверяет --strict-config.
 * Выключено то, что шло бы мимо ядра или наружу: веб-поиск, приложения и плагины (в том числе браузер и управление
 * компьютером), свои субагенты программы, её память. Имена ключей сверены 2026-12-12 на codex-cli 0.177.3
 * (`codex features list`, незнакомое имя или значение --strict-config отвергает):
 * - approvals_reviewer = "user": с 0.177 запросы одобрения у сессий OpenAI по умолчанию решает субагент программы
 *   (auto_review), то есть мимо ядра. "user" возвращает их клиенту — в canUseTool ядра; сессия ещё и сверяет ответ
 *   thread/start (session.ts);
 * - субагентов выключает [agents] enabled = false; прежний features.multi_agent устарел (программа пишет ошибку в
 *   stderr) и держит только старый путь, а multi_agent_v2 включил бы субагентов мимо [agents] — он выключен явно.
 */
export const CONFIG = `# Профиль Codex для Jarvis. Файл пишет ядро перед каждым стартом программы: правки руками не сохранятся.
model_provider = "openai"
forced_login_method = "chatgpt"
web_search = "disabled"
approvals_reviewer = "user"

[agents]
enabled = false

[features]
apps = false
plugins = false
multi_agent_v2 = false
memories = false
browser_use = false
computer_use = false
`;

/** Сервер протокола по stdio. --strict-config: опечатка в config.toml — отказ старта, а не молча другой вход. */
// До start и resume, включая служебные процессы. Профиль общий для нескольких ядер.
export const ARGS = ["--strict-config", "--disable", "goals", "--enable", "default_mode_request_user_input", "app-server", "--listen", "stdio://"];

/**
 * Песочница Windows не готова (windowsSandbox/readiness): у сессии нет оболочки вовсе, только ответы текстом и
 * инструменты ядра. Иначе команда шла бы без песочницы. Флаги — равнозначны features.<имя> = false (сверено config/read).
 */
export const NO_SHELL = ["--disable", "shell_tool", "--disable", "unified_exec"];

/** Положить профиль и его config.toml. Бросает, если папку не создать. */
export function prepareHome(home: string): void {
  fs.mkdirSync(home, { recursive: true });
  const file = path.join(home, "config.toml");
  let have = "";
  try {
    have = fs.readFileSync(file, "utf8");
  } catch {
    // файла ещё нет
  }
  if (have !== CONFIG) fs.writeFileSync(file, CONFIG);
}

/**
 * Поднять сервер протокола. Рабочая папка — профиль: папку проекта разговор получает в thread/start. extra — флаги
 * после ARGS (NO_SHELL). Бросает, если процесс не создать.
 */
export function startServer(d: CodexDeps, exe: string, home: string, extra: readonly string[] = [], vars: Record<string, string> = {}): ChildProcess {
  return (d.spawn ?? nodeSpawn)(exe, [...ARGS, ...extra], { cwd: home, env: { ...codexEnv(d, home), ...vars }, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
}

/** Сколько программа ждёт ответа хука, с: решение ядра может ждать клика владельца (карточка Обычного уровня). */
export const GATE_WAIT_S = 86400;

/** Объект с ключами по порядку на всех уровнях: так программа приводит запись хука к виду для отпечатка. */
const sorted = (v: unknown): unknown =>
  Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted((v as Record<string, unknown>)[k])])) : v;

/**
 * Перехват ядра у Codex — хук preToolUse на все инструменты: мост в режиме gate (engines/bridge.mjs), который отдаёт вход
 * хука решению запуска по каналу ядра. Хук уходит в thread/start.config (слой настроек сессии), config.toml профиля не
 * меняется. Сверено живыми пробами 2026-12-12 на codex-cli 0.177.3:
 * - хук без записи доверия программа не запускает вовсе (trustStatus untrusted), поэтому запись доверия идёт рядом в
 *   hooks.state: ключ — «<корень диска профиля><session-flags>\config.toml:pre_tool_use:0:0», отпечаток — sha256 от JSON с
 *   ключами по порядку записи { event_name, matcher, hooks: [обработчик с async: false] }; сессия сверяет его по hooks/list;
 * - команду хука программа запускает через PowerShell: путь в кавычках без & не запускается, а упавший хук вызов НЕ
 *   останавливает (сессия на это снимает запуск, session.ts) — отсюда & и одинарные кавычки (без подстановок);
 * - хук видит команду оболочки (tool_name Bash, команда как её написала модель), apply_patch (текст патча) и инструменты
 *   MCP (mcp__<сервер>__<имя>); отказ — permissionDecision deny с причиной, «спросить» программа не принимает.
 */
export function gateHook(node: string, bridge: string, home: string): { command: string; config: Record<string, unknown> } {
  const q = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const command = `& ${q(node)} ${q(bridge)} gate`;
  const handler = { type: "command", command, timeout: GATE_WAIT_S };
  const key = `${path.join(path.parse(path.resolve(home)).root, "<session-flags>", "config.toml")}:pre_tool_use:0:0`;
  return { command, config: { PreToolUse: [{ matcher: "*", hooks: [handler] }], state: { [key]: { trusted_hash: hookHash(handler) } } } };
}

/** Отпечаток записи хука preToolUse с matcher «*», как его считает программа для доверия (сверено пробой 12.12). */
export function hookHash(handler: { type: string; command: string; timeout: number }): string {
  const identity = { event_name: "pre_tool_use", matcher: "*", hooks: [{ ...handler, async: false }] };
  return `sha256:${createHash("sha256").update(JSON.stringify(sorted(identity))).digest("hex")}`;
}

/** Снять процесс со всеми потомками (песочница и помощники программы). */
export function killTree(d: CodexDeps, pid: number): void {
  if (d.killTree) return d.killTree(pid);
  if (process.platform !== "win32") {
    try {
      process.kill(pid);
    } catch {
      // процесс уже завершился
    }
    return;
  }
  nodeSpawn("taskkill", ["/T", "/F", "/PID", String(pid)], { windowsHide: true, stdio: "ignore" }).on("error", () => undefined);
}
