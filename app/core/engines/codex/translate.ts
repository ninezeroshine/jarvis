// Перевод с языка Codex (app-server) на язык Run — сообщения Agent SDK, сигнал квоты и причина сбоя хода. Процесса,
// разрешений и очереди здесь нет: только что во что превращается.
//
// Сверено по схеме протокола codex-cli 0.177.3 (`codex app-server generate-ts`; 0.153.2 — прежняя сверка):
// - текст модели идёт кусками item/agentMessage/delta, а item/completed того же элемента несёт его целиком — текст
//   берётся один раз, из кусков; целиком — только если кусков не было;
// - действия — элементы commandExecution, fileChange, mcpToolCall и другие: item/started открывает шаг, item/completed
//   закрывает его выводом;
// - итог хода — turn/completed со статусом completed, interrupted или failed; причина сбоя — turn.error.codexErrorInfo;
// - запрос одобрения правки (item/fileChange/requestApproval) самих правок не несёт: они в элементе fileChange.
import path from "node:path";
import { projectCommand } from "../../commands.ts";
import type { QuotaSignal } from "../../quota.ts";
import type { EngineFailure, EngineLimit, EngineStatus } from "../types.ts";
import type { CodexLimits } from "./limits.ts";

type Raw = Record<string, unknown>;
export const obj = (v: unknown): Raw | null => (v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : null);
const str = (v: unknown, max = 200): string => (typeof v === "string" ? v.slice(0, max) : "");

// ---------- вход ----------

/**
 * Аккаунт из ответа account/read и отказ, если вход не через ChatGPT. Тот же предохранитель, что apiKeySource у
 * Claude Code (core/runner.ts), но у Codex он проверяется до запроса к модели: в карточке и перед каждой сессией.
 */
export function accountOf(response: unknown): { account: EngineStatus["account"]; problem: string | null } {
  const a = obj(obj(response)?.account);
  if (!a) return { account: null, problem: null };
  const kind = str(a.type, 40) || "unknown";
  const account = { kind, email: str(a.email) || null, plan: str(a.planType, 60) || null };
  if (kind === "chatgpt") return { account, problem: null };
  return {
    account,
    problem: `Профиль Codex вошёл не через ChatGPT (${kind === "apiKey" ? "ключом API" : kind}): так программа тратила бы деньги по счёту, а не подписку. Jarvis с таким входом не работает — войди через ChatGPT.`,
  };
}

// ---------- сбой хода и квота ----------

/** Причины сбоя Codex по виду. Незнакомая — other: маршрут на неё не переключается. */
const FAILURES: Record<string, EngineFailure["kind"]> = {
  usageLimitExceeded: "quota",
  // Потолок трат шлюза организации: до его сброса отказывает любой ход, как и при исчерпанном лимите подписки
  gatewaySpendLimitExceeded: "quota",
  unauthorized: "auth",
  serverOverloaded: "network",
  rateLimitExceeded: "network",
  // С 0.177: ёмкость модели временно занята — как перегрузка; модели нет в каталоге аккаунта — дело модели
  flexUnavailable: "network",
  policyCapacityUnavailable: "network",
  modelNotFound: "model",
  internalServerError: "network",
  httpConnectionFailed: "network",
  responseStreamConnectionFailed: "network",
  responseStreamDisconnected: "network",
  responseTooManyFailedAttempts: "network",
  contextWindowExceeded: "model",
  badRequest: "model",
  cyberPolicy: "policy",
  bioPolicy: "policy",
  misalignmentPolicyViolation: "policy",
};

/** Тема правил, по которым OpenAI отклонил запрос. */
const TOPICS: Record<string, string> = { cyberPolicy: "cyber", bioPolicy: "bio" };

/**
 * Имя причины: строка или ключ единственного поля объекта ({ httpConnectionFailed: { httpStatusCode } }). Протокол пишет
 * cyberPolicy, журнал той же программы — cyber_policy: имя одно.
 */
function errorCode(info: unknown): string {
  const o = obj(info);
  const name = typeof info === "string" ? info : o ? (Object.keys(o)[0] ?? "") : "";
  return name.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase());
}

/** Причина сбоя хода из TurnError. Текст — сообщение программы и её код, без хвоста подробностей. */
export function failureOf(error: unknown): EngineFailure & { code: string } {
  const e = obj(error);
  const code = errorCode(e?.codexErrorInfo);
  const kind = FAILURES[code] ?? "other";
  const said = str(e?.message, 800).replace(/\s+/g, " ").trim() || "ход не удался";
  // «overloaded» в тексте Run читает как перегрузку сервера и повторяет ход один раз (apiTrouble в core/runner.ts)
  const text = `Codex: ${said}${code ? ` (${code}${code === "serverOverloaded" ? ", overloaded" : ""})` : ""}`;
  return { type: "failure", kind, text, code, ...(TOPICS[code] ? { category: TOPICS[code] } : {}) };
}

/**
 * Сигнал квоты из замера лимита. Отказ — программа сама сказала «достигнут» (rateLimitReachedType, spendControlReached)
 * или окно израсходовано на 100 %; срок — самый поздний сброс таких окон, без срока — null (ядро отступит само).
 * Каталог расходует общий лимит codex. Другие группы без известного списка моделей остаются в замерах для панели.
 */
export function quotaOf(lim: CodexLimits, now = Date.now()): QuotaSignal {
  const windows = lim.windows.filter((w) => w.limit === "codex" && (!w.resetsAt || w.resetsAt > now)).map((w) => ({ id: w.window, usedPct: w.usedPct, resetsAtMs: w.resetsAt, rejected: w.usedPct >= 100 }));
  const full = windows.filter((w) => w.rejected);
  const resets = (full.length ? full : lim.reached ? windows : []).map((w) => w.resetsAtMs).filter((n): n is number => n !== null);
  const rejected = !!lim.reached || full.length > 0;
  return { rejected, scope: "all", untilMs: rejected && resets.length ? Math.max(...resets) : null, windows };
}

/** Отказ по лимиту без замера (сбой usageLimitExceeded посреди хода): срок — из последнего замера, если он его знает. */
export function rejectedQuota(last: CodexLimits | null): QuotaSignal {
  const known = last ? quotaOf(last) : null;
  return { rejected: true, scope: "all", untilMs: known?.rejected ? known.untilMs : null, windows: known?.windows ?? [] };
}

/**
 * Замер лимита в строки общего учёта (EngineLimit): «Топливо», live_state и порог владельца. Модели каталога тратят
 * основной лимит «codex»; у других лимитов программы состав моделей неизвестен — список пуст.
 */
export function limitRows(lim: CodexLimits, catalog: readonly string[]): EngineLimit[] {
  // Отображаемые названия могут совпасть у двух разных групп. В журнале ключом служит их id.
  return lim.windows.map((w) => ({ group: w.limit, models: w.limit === "codex" ? [...catalog] : [], window: w.window, remainingPct: 100 - w.usedPct, resetsAt: w.resetsAt }));
}

// ---------- сообщения запуску ----------

/** Сообщение из очереди Run во вход хода Codex. Тип, который программа не принимает, остаётся строкой-пометкой. */
export function inputOf(content: unknown): Raw[] {
  const text = (t: string) => ({ type: "text", text: t, text_elements: [] });
  if (typeof content === "string") return [text(content)];
  const out: Raw[] = [];
  for (const b of Array.isArray(content) ? (content as Raw[]) : []) {
    const src = obj(b?.source);
    if (b?.type === "text" && typeof b.text === "string") out.push(text(b.text));
    else if (b?.type === "image" && src?.type === "base64" && typeof src.data === "string") out.push({ type: "image", url: `data:${str(src.media_type, 60) || "image/png"};base64,${src.data}` });
    else out.push(text("[вложение не передано: программа принимает только текст и изображения]"));
  }
  return out.length ? out : [text("")];
}

// ---------- запросы одобрения ----------

/** Вызов, который ядро судит: имя и вход в том виде, в каком их разбирают правила (core/policy.ts). */
export interface Ask {
  name: string;
  input: Raw;
}

/** Одна папка: без учёта регистра, вида слешей и косой черты в конце (программа шлёт обратные, проект бывает с прямыми). */
const dirKey = (p: string) => p.replace(/[\\/]+/g, "\\").replace(/\\$/, "").toLowerCase();
const same = (a: string, b: string) => dirKey(a) === dirKey(b);

/**
 * Строка команды Codex — склейка argv по правилам POSIX-оболочки (shlex): '…' дословно, "…" с \ перед " \ $ `,
 * \ вне кавычек, соседние куски — одно слово. Сверено 18.12 на 2976 командах истории профиля: тело -Command совпало
 * с commandActions самой программы во всех. null — кавычка не закрыта.
 */
export function argvOf(s: string): string[] | null {
  const out: string[] = [];
  let cur: string | null = null;
  for (let i = 0; i < s.length; ) {
    const ch = s[i]!;
    if (/\s/.test(ch)) {
      if (cur !== null) out.push(cur);
      cur = null;
      i++;
      continue;
    }
    cur ??= "";
    if (ch === "'") {
      const j = s.indexOf("'", i + 1);
      if (j < 0) return null;
      cur += s.slice(i + 1, j);
      i = j + 1;
    } else if (ch === '"') {
      for (i++; ; ) {
        if (i >= s.length) return null;
        const c = s[i]!;
        if (c === '"') {
          i++;
          break;
        }
        if (c === "\\" && i + 1 < s.length && '"\\$`'.includes(s[i + 1]!)) {
          cur += s[i + 1];
          i += 2;
        } else {
          cur += c;
          i++;
        }
      }
    } else if (ch === "\\" && i + 1 < s.length) {
      cur += s[i + 1];
      i += 2;
    } else {
      cur += ch;
      i++;
    }
  }
  if (cur !== null) out.push(cur);
  return out;
}

/**
 * Оболочка, которую ядро снимает: только установленные места PowerShell — Windows PowerShell в System32, PowerShell 7
 * в Program Files и pwsh из пакета Codex (рантайм с 14.12). Путь оболочки модель задаёт сама (параметр shell у
 * exec_command), поэтому pwsh.exe из папки проекта и голое имя (Windows ищет его сначала в папке вызова) не снимаются.
 */
const PS_EXE = /^[A-Za-z]:\\(?:Windows\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe|Program Files\\PowerShell\\[^\\]+\\pwsh\.exe|Program Files\\WindowsApps\\OpenAI\.Codex[^\\]*\\(?:[^\\]+\\)*pwsh\.exe)$/i;
/** Флаги перед -Command, которые не меняют, что выполнится (-NoProfile Codex ставит при login: false, живой ход 18.12). */
const PS_QUIET = /^-(?:NoProfile|NoLogo|NonInteractive)$/i;

/**
 * Команда без обёртки "<оболочка>" [-NoProfile|-NoLogo|-NonInteractive] -Command '<тело>': программа выполняет тело
 * как сценарий PowerShell, поэтому политика судит само тело. Любой другой вид — свои флаги (-File, -EncodedCommand,
 * -ExecutionPolicy), лишние слова после тела, оболочка не из PS_EXE — остаётся как есть: политика видит запуск
 * программы целиком. command — строка (запрос одобрения, элемент ленты) или argv (вход хука массивом).
 */
export function unwrapCommand(command: string | readonly string[]): string {
  const raw = typeof command === "string" ? command : command.join(" ");
  const argv = typeof command === "string" ? argvOf(command.trim()) : command;
  const k = (argv?.length ?? 0) - 2;
  if (!argv || k < 1 || !PS_EXE.test(argv[0]!.replace(/\//g, "\\"))) return raw;
  return /^-Command$/i.test(argv[k]!) && argv.slice(1, k).every((a) => PS_QUIET.test(a)) ? argv[k + 1]! : raw;
}

/**
 * Запрос на команду (item/commandExecution/requestApproval). null — запрос неполный или такой, который ядро не судит
 * (ввод в идущую команду writeStdin; humanCommand с 0.177 — его программа шлёт только клиенту, заявившему
 * requiredHumanApproval, Jarvis его не заявляет): отказ без карточки. Команда в папке проекта без сетевых поправок — PowerShell, как у
 * Antigravity. Другая папка или запрос сети — под своим именем со всем входом: для ядра это незнакомый инструмент,
 * то есть карточка владельцу. Обёртку powershell.exe -Command, в которой Codex присылает команду на Windows, ядро
 * снимает (unwrapCommand): политика судит саму команду.
 */
export function commandAsk(p: Raw, cwd: string, reads = false): Ask | null {
  if (p.kind !== undefined && p.kind !== null && p.kind !== "command") return null;
  if (reads && (typeof p.command !== "string" || p.command.length > 20000 ||
    (p.cwd != null && (typeof p.cwd !== "string" || p.cwd.length > 1000)))) return null;
  const command = unwrapCommand(str(p.command, 20000).trim()).trim();
  if (!command) return null;
  const reason = str(p.reason, 400);
  const net = p.networkApprovalContext ?? null;
  const amend = Array.isArray(p.proposedNetworkPolicyAmendments) && p.proposedNetworkPolicyAmendments.length ? p.proposedNetworkPolicyAmendments : null;
  const dir = str(p.cwd, 1000);
  if (net || amend || (reads ? !projectCommand(command, cwd, dir).safe : dir && !same(dir, cwd)))
    return { name: "CodexCommand", input: { command, cwd: dir || cwd, ...(reason ? { reason } : {}), ...(net ? { network: net } : {}), ...(amend ? { networkAmendments: amend } : {}) } };
  return { name: "PowerShell", input: { command, ...(reads ? { readCwd: dir } : {}), ...(reason ? { description: reason } : {}) } };
}

/** Строки правки из единого диффа: что убрано и что добавлено. */
function diffSides(diff: string): { removed: string; added: string } {
  const removed: string[] = [];
  const added: string[] = [];
  for (const l of diff.split(/\r?\n/)) {
    if (l.startsWith("---") || l.startsWith("+++") || l.startsWith("@@")) continue;
    if (l.startsWith("-")) removed.push(l.slice(1));
    else if (l.startsWith("+")) added.push(l.slice(1));
  }
  return { removed: removed.join("\n"), added: added.join("\n") };
}

/**
 * Запрос на правку файлов (item/fileChange/requestApproval): правки берутся из элемента fileChange, который программа
 * открыла раньше. Каждая правка — отдельный вызов для ядра: новый файл — Write, изменение — Edit (перенос — ещё и
 * Write по новому пути), удаление — под своим именем, то есть карточка. Пустой список — запрос неполный; просьба
 * расширить запись на всю папку до конца сессии (grantRoot) — отказ: каждая правка идёт через ядро.
 */
export function fileAsks(item: Raw | null, p: Raw): Ask[] | null {
  if (p.grantRoot) return null;
  const changes = Array.isArray(item?.changes) ? (item.changes as unknown[]).map(obj).filter((c): c is Raw => !!c) : [];
  if (!changes.length) return null;
  const out: Ask[] = [];
  for (const c of changes) {
    const file = str(c.path, 1000);
    const kind = str(obj(c.kind)?.type, 20);
    const diff = str(c.diff, 200000);
    if (!file || !kind) return null;
    const { removed, added } = diffSides(diff);
    if (kind === "add") out.push({ name: "Write", input: { file_path: file, content: added || diff } });
    else if (kind === "delete") out.push({ name: "CodexDeleteFile", input: { file_path: file } });
    else if (kind === "update") {
      out.push({ name: "Edit", input: { file_path: file, old_string: removed, new_string: added } });
      const moved = str(obj(c.kind)?.move_path, 1000);
      if (moved) out.push({ name: "Write", input: { file_path: moved, content: added } });
    } else return null;
  }
  return out;
}

/**
 * Запрос расширить права песочницы (item/permissions/requestApproval): сеть, чтение и запись вне песочницы. Всегда
 * под своим именем со всем входом — карточка владельцу. Без поля permissions — запрос неполный.
 */
export function permissionsAsk(p: Raw): Ask | null {
  const perms = obj(p.permissions);
  if (!perms) return null;
  return { name: "CodexPermissions", input: { cwd: str(p.cwd, 1000), reason: str(p.reason, 400), network: perms.network ?? null, fileSystem: perms.fileSystem ?? null } };
}

// ---------- перехват до инструмента (хук preToolUse исполнителя) ----------

/** Имена инструмента оболочки во входе хука: Bash (живая проба 12.12) и имена самих инструментов программы. */
const SHELL_HOOK = new Set(["Bash", "shell", "shell_command", "exec_command", "local_shell", "unified_exec"]);

/**
 * Правки из текста apply_patch: на каждый файл — вызов, который политика судит по пути. Новый файл — Write с
 * содержимым, изменение — Edit (перенос — ещё и Write по новому пути), удаление — Edit с пустыми строками (правила ядра
 * для файла — по пути). Пути — от папки вызова. Ни одного заголовка файла — null: патч не разобран, вызов не идёт.
 */
export function patchCalls(patch: string, cwd: string): Ask[] | null {
  const out: Ask[] = [];
  let cur: { kind: "add" | "update" | "delete"; file: string; plus: string[]; minus: string[]; moved: string | null } | null = null;
  const flush = () => {
    if (!cur) return;
    const added = cur.plus.join("\n");
    if (cur.kind === "add") out.push({ name: "Write", input: { file_path: cur.file, content: added } });
    else if (cur.kind === "delete") out.push({ name: "Edit", input: { file_path: cur.file, old_string: "", new_string: "" } });
    else {
      out.push({ name: "Edit", input: { file_path: cur.file, old_string: cur.minus.join("\n"), new_string: added } });
      if (cur.moved) out.push({ name: "Write", input: { file_path: cur.moved, content: added } });
    }
    cur = null;
  };
  const at = (p: string) => path.resolve(cwd, p.trim());
  for (const line of patch.split(/\r?\n/)) {
    const head = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
    if (head) {
      flush();
      cur = { kind: head[1]!.toLowerCase() as "add" | "update" | "delete", file: at(head[2]!), plus: [], minus: [], moved: null };
      continue;
    }
    const move = /^\*\*\* Move to: (.+)$/.exec(line);
    if (move && cur) cur.moved = at(move[1]!);
    else if (cur && line.startsWith("+")) cur.plus.push(line.slice(1));
    else if (cur && line.startsWith("-")) cur.minus.push(line.slice(1));
  }
  flush();
  return out.length ? out : null;
}

/** Имя инструмента MCP так, как его записал запуск: программа могла заменить в имени сервера знаки вне [A-Za-z0-9_]. */
function mcpName(name: string, servers: readonly string[]): string {
  const rest = name.slice("mcp__".length);
  for (const s of [...servers].sort((a, b) => b.length - a.length))
    for (const v of [s, s.replace(/[^A-Za-z0-9_]/g, "_")]) if (rest.startsWith(`${v}__`)) return `mcp__${s}__${rest.slice(v.length + 2)}`;
  return name;
}

/**
 * Вход хука preToolUse — в вызовы, которые судит перехват ядра (preGate). Команда оболочки — PowerShell (на Windows
 * программа выполняет команды в нём); apply_patch — по вызову на файл (patchCalls); MCP — под именем, которое знает
 * запуск (servers — серверы, отданные программе); остальное — под своим именем со всем входом. null — вход не разобран.
 */
export function hookCalls(e: Raw, cwd: string, servers: readonly string[], reads = false, refusal?: (why: string) => void): Ask[] | null {
  const name = str(e.tool_name, 200);
  const input = obj(e.tool_input) ?? {};
  const dir = str(e.cwd, 1000) || cwd;
  if (!name) return null;
  if (SHELL_HOOK.has(name)) {
    if (reads && (typeof (input.command ?? input.cmd) === "string" && String(input.command ?? input.cmd).length > 20000 ||
        typeof e.cwd === "string" && e.cwd.length > 1000)) return null;
    const raw = Array.isArray(input.command) ? input.command.map((x) => String(x)) : str(input.command ?? input.cmd, 20000).trim();
    const command = unwrapCommand(raw).trim();
    if (reads) {
      // preToolUse у Bash передаёт фактическую папку в событии, внутри tool_input только command.
      const actual = str(e.cwd, 1000);
      const v = projectCommand(command, cwd, actual);
      if (!v.safe) {
        refusal?.(v.reason);
        return null;
      }
      return [{ name: "PowerShell", input: { command, readCwd: actual } }];
    }
    return command ? [{ name: "PowerShell", input: { command } }] : null;
  }
  if (name === "apply_patch") return patchCalls(str(input.command ?? input.input ?? input.patch, 400000), dir);
  if (name.startsWith("mcp__")) return [{ name: mcpName(name, servers), input }];
  return [{ name, input }];
}

// ---------- лента ----------

type Emit = (m: Raw) => void;

/** Как элемент Codex выглядит шагом в ленте: имя и вход для показа. null — не шаг (текст, рассуждение, план). */
export function stepOf(item: Raw): Ask | null {
  const t = str(item.type, 40);
  if (t === "commandExecution") return { name: "PowerShell", input: { command: unwrapCommand(str(item.command, 4000)) } };
  if (t === "fileChange") {
    const files = (Array.isArray(item.changes) ? (item.changes as unknown[]) : [])
      .flatMap(c => [str(obj(c)?.path, 32767), str(obj(obj(c)?.kind)?.move_path, 32767)]).filter(Boolean);
    return { name: "Edit", input: { file_path: files.join(", "), ...(files.length > 1 ? { file_paths: files } : {}) } };
  }
  if (t === "mcpToolCall") return { name: `mcp__${str(item.server, 60)}__${str(item.tool, 60)}`, input: obj(item.arguments) ?? {} };
  if (t === "webSearch") return { name: "WebSearch", input: { query: str(item.query, 400) } };
  // Картинку с диска модель открыла инструментом view_image: байтов программа не отдаёт, только путь — панель покажет файл
  if (t === "imageView") return { name: "Read", input: { file_path: str(item.path, 1000) } };
  if (["userMessage", "hookPrompt", "agentMessage", "reasoning", "plan", "contextCompaction", "enteredReviewMode", "exitedReviewMode", "functionCallOutput", "subAgentActivity"].includes(t)) return null;
  return t ? { name: t, input: {} } : null;
}

/** Вывод шага текстом: вывод команды, список правок, ответ инструмента MCP. */
function stepText(item: Raw): string {
  const t = item.type;
  if (t === "commandExecution") {
    const out = str(item.aggregatedOutput, 20000);
    const code = typeof item.exitCode === "number" ? item.exitCode : null;
    return `${out}${code !== null && code !== 0 ? `\n[код выхода ${code}]` : ""}`;
  }
  if (t === "fileChange")
    return (Array.isArray(item.changes) ? (item.changes as unknown[]) : [])
      .map(obj)
      .filter((c): c is Raw => !!c)
      .map((c) => `${str(obj(c.kind)?.type, 20)} ${str(c.path, 300)}\n${str(c.diff, 3000)}`)
      .join("\n");
  if (t === "mcpToolCall") {
    const err = str(obj(item.error)?.message, 2000);
    if (err) return err;
    const content = obj(item.result)?.content;
    return (Array.isArray(content) ? content : []).map((c) => str(obj(c)?.text, 20000)).filter(Boolean).join("\n");
  }
  return "";
}

/** Ответ шага для ленты: текст, а с картинками из ответа MCP (скриншот браузера) — блоками, как у Claude Code. */
function stepResult(item: Raw): string | Raw[] {
  const text = stepText(item);
  const content = item.type === "mcpToolCall" ? obj(item.result)?.content : null;
  const images = (Array.isArray(content) ? content : []).map(obj).filter((c): c is Raw => c?.type === "image");
  return images.length ? [...(text ? [{ type: "text", text }] : []), ...images] : text;
}

/** Правка файлов структурно, как tool_use_result у Claude Code: из неё ядро строит «было — стало» (core/step-diff.ts). */
function changesOf(item: Raw): Raw {
  if (item.type !== "fileChange" || !Array.isArray(item.changes)) return {};
  const files = item.changes.map(obj).filter((c): c is Raw => !!c).map((c) => ({
    path: str(c.path, 32767), kind: str(obj(c.kind)?.type, 20), diff: str(c.diff, 400_000),
    ...(obj(c.kind)?.move_path ? { moved: str(obj(c.kind)?.move_path, 32767) } : {}),
    ...(typeof c.diff === "string" && c.diff.length > 400_000 ? { cut: true } : {}),
  }));
  return { tool_use_result: { files } };
}

/** Шаг закончился ошибкой: отклонён, не удался, команда вышла с ошибкой. */
function stepFailed(item: Raw): boolean {
  if (item.status === "failed" || item.status === "declined") return true;
  return item.type === "commandExecution" && typeof item.exitCode === "number" && item.exitCode !== 0;
}

/**
 * Поток одного хода: куски текста модели — в реплики, элементы-действия — в шаги с ответами. Ключ — id элемента
 * программы: повторный item/completed того же элемента ничего не добавляет.
 */
export class Feed {
  private readonly emit: Emit;
  private text: { id: string; said: string } | null = null;
  /** Элементы-реплики, которые уже ушли целиком: их поздний item/completed — не новая реплика. */
  private said = new Set<string>();
  private startedText?: string;
  private steers: { uuid: string; prior?: string }[] = [];

  /** Подтверждение turn/steer само по себе не доказывает чтение. Хвост прежней реплики тоже. */
  acceptedSteer(attempts: string[]) {
    for (const uuid of attempts) this.steers.push({ uuid, prior: this.startedText ?? this.text?.id });
  }

  private reply(id: string) {
    this.startedText = id;
    const ids = this.steers.filter(s => s.prior !== id).map(s => s.uuid);
    if (!ids.length) return {};
    this.steers = this.steers.filter(s => s.prior === id);
    return { user_message_uuids: ids };
  }
  /** Рассуждение, чья сводка идёт кусками; summary — часть сводки, на которой остановились. */
  private thought: { id: string; part: number } | null = null;
  private calls = new Map<string, { done: boolean }>();
  private used = 0;
  /** Токены вывода: накопленный итог разговора по последнему уведомлению, итог идущего хода, ещё не отданные репликой. */
  private total: number | null = null;
  private turn = 0;
  private fresh = 0;

  constructor(emit: Emit) {
    this.emit = emit;
  }

  /**
   * Вывод модели из thread/tokenUsage/updated. total — накопленный за разговор: повтор уведомления ничего не добавляет.
   * У первого уведомления прошлого итога нет, а у продолженного разговора в нём сидят прежние ходы, поэтому берётся last.
   */
  spent(total: unknown, last: unknown) {
    if (typeof total !== "number" || !(total >= 0)) return;
    const grew = this.total === null ? (typeof last === "number" && last > 0 ? last : 0) : Math.max(0, total - this.total);
    this.total = total;
    this.turn += grew;
    this.fresh += grew;
  }

  /** Вывод модели за ход: отдаётся один раз, итогом хода. */
  turnOutput(): number {
    const n = this.turn;
    this.turn = 0;
    return n;
  }

  context(inputTokens: unknown) {
    if (typeof inputTokens === "number" && inputTokens >= 0) this.used = inputTokens;
  }

  private usage() {
    const n = this.fresh;
    this.fresh = 0;
    return { input_tokens: this.used, output_tokens: n };
  }

  /** Кусок текста элемента item: первый кусок открывает реплику, кусок другого элемента закрывает прежнюю. */
  delta(item: string, text: string) {
    if (!text || this.said.has(item)) return;
    this.closeThought();
    if (this.text && this.text.id !== item) this.closeText();
    if (!this.text) {
      this.text = { id: item, said: "" };
      this.emit({ type: "stream_event", ...this.reply(item), event: { type: "message_start", message: { id: `codex-${item}` } } });
      this.emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } });
    }
    this.text.said += text;
    this.emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  }

  /**
   * Кусок сводки рассуждения (item/reasoning/summaryTextDelta): само рассуждение программа не отдаёт. Готовой реплики у
   * него нет — Run принял бы её за ход; сводки нет — ничего и не показывается.
   */
  think(item: string, text: string, part: unknown = 0) {
    if (!text || this.said.has(item)) return;
    const n = typeof part === "number" ? part : 0;
    if (this.thought?.id !== item) {
      this.closeText();
      this.closeThought();
      this.thought = { id: item, part: n };
      this.emit({ type: "stream_event", event: { type: "message_start", message: { id: `codex-${item}` } } });
      this.emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } });
    }
    const gap = n !== this.thought!.part ? "\n\n" : "";
    this.thought!.part = n;
    this.emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: gap + text } } });
  }

  private closeThought() {
    if (!this.thought) return;
    this.said.add(this.thought.id);
    this.thought = null;
    this.emit({ type: "stream_event", event: { type: "content_block_stop" } });
  }

  /** План хода (turn/plan/updated) — тем же TodoWrite, что у Claude Code. Без id и расхода: это не ответ модели. */
  plan(steps: unknown) {
    const todos = (Array.isArray(steps) ? steps : []).map(obj).filter((s): s is Raw => !!s).map((s) => ({ content: str(s.step, 300), status: s.status }));
    if (todos.length) this.emit({ type: "assistant", message: { content: [{ type: "tool_use", name: "TodoWrite", input: { todos } }] } });
  }

  /** Реплика кончилась: готовое сообщение с тем текстом, что уже показан кусками. */
  closeText() {
    this.closeThought();
    const t = this.text;
    if (!t) return;
    this.text = null;
    this.said.add(t.id);
    this.emit({ type: "stream_event", event: { type: "content_block_stop" } });
    this.emit({ type: "assistant", message: { id: `codex-${t.id}`, content: [{ type: "text", text: t.said }], usage: this.usage() } });
  }

  /** Шаг открыт (item/started или запрос одобрения раньше него). Возвращает true, если шаг новый. */
  start(id: string, step: Ask): boolean {
    if (!id || this.calls.has(id)) return false;
    this.closeText();
    this.calls.set(id, { done: false });
    this.emit({ type: "assistant", message: { id: `codex-${id}`, content: [{ type: "tool_use", id, name: step.name, input: step.input }], usage: this.usage() } });
    return true;
  }

  /** item/started. Возвращает true, если открыт новый шаг (для счёта шагов). */
  started(item: Raw): boolean {
    if (item.type === "agentMessage" && typeof item.id === "string") this.startedText = item.id;
    const step = stepOf(item);
    return step ? this.start(str(item.id, 200), step) : false;
  }

  /** item/completed. Возвращает true, если открыт новый шаг (элемент пришёл сразу готовым). */
  completed(item: Raw): boolean {
    const id = str(item.id, 200);
    if (item.type === "agentMessage") {
      if (this.text?.id === id) return (this.closeText(), false);
      const full = str(item.text, 200000);
      if (!id || this.said.has(id) || !full) return false;
      // Реплика без кусков: целиком, один раз
      this.closeText();
      this.said.add(id);
      this.emit({ type: "assistant", ...this.reply(id), message: { id: `codex-${id}`, content: [{ type: "text", text: full }], usage: this.usage() } });
      return false;
    }
    if (item.type === "contextCompaction") {
      this.emit({ type: "system", subtype: "compact_boundary" });
      return false;
    }
    if (item.type === "reasoning") {
      // Сводка пришла целиком, без кусков
      if (this.thought?.id !== id) this.think(id, (Array.isArray(item.summary) ? item.summary : []).map((s) => str(s, 20000)).filter(Boolean).join("\n\n"));
      if (this.thought?.id === id) this.closeThought();
      return false;
    }
    const step = stepOf(item);
    if (!step) return false;
    const fresh = this.start(id, step);
    const c = this.calls.get(id);
    if (!c || c.done) return fresh;
    c.done = true;
    this.emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: stepResult(item), is_error: stepFailed(item), ...(item.type === "commandExecution" && typeof item.exitCode === "number" ? { exitCode: item.exitCode } : {}) }] }, ...changesOf(item) });
    return fresh;
  }

  /** Ход кончился, а часть шагов осталась без ответа (отменённый ход): закрыть их в ленте. */
  settle(note: string) {
    this.steers = [];
    this.startedText = undefined;
    this.closeText();
    for (const [id, c] of this.calls) {
      if (c.done) continue;
      c.done = true;
      this.emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: note, is_error: true, unanswered: true }] } });
    }
  }
}
