import type { SDKControlGetContextUsageResponse, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { EngineLive, EngineSession, LiveMethod } from "./engines/types.ts";
import { fail } from "./errors.ts";
import { redact } from "./redact.ts";
import type { Run } from "./runner.ts";
import { commandsFor, type Command } from "./suggest.ts";

export function available(method: LiveMethod, q: EngineSession | null) {
  if (method === "branch" || method === "compactHint" || method === "compact") return true;
  return !q || !!q[method];
}

// Только запрос кнопки. Написанное в разговоре и вставки ядра не превращаются в RPC.
export const compactRequests = new WeakSet<SDKUserMessage>();

export class SessionAction {
  busy = false;
  async once<T>(fn: () => Promise<T>) {
    if (this.busy) throw new Error("Предыдущий запрос ещё выполняется");
    this.busy = true;
    try {
      return await fn();
    } finally {
      this.busy = false;
    }
  }
  private done?: (confirmed: boolean) => void;
  confirmed = false;
  get compacting() { return !!this.done; }
  start() {
    this.confirmed = false;
    return new Promise<boolean>((resolve) => { this.done = resolve; });
  }
  boundary() { this.confirmed = true; }
  finish(success = false) {
    this.done?.(success && this.confirmed);
    this.done = undefined;
  }
}

export function contextRows(data: SDKControlGetContextUsageResponse) {
  const groups = new Map<string, number>();
  for (const c of data.categories) {
    if (c.kind !== "used") continue;
    const label = c.id === "messages" ? "Переписка" : c.id === "memory_files" ? "Файлы памяти"
      : c.id === "system_prompt" || c.id === "mcp_instructions" ? "Правила"
      : c.id === "system_tools" || c.id === "mcp_tools" || c.id === "skills" || c.id === "custom_agents" ? "Инструменты" : "Прочее";
    groups.set(label, (groups.get(label) ?? 0) + c.tokens);
  }
  return [...groups].map(([label, tokens]) => ({ label, tokens }));
}

// Ответы могут содержать конфигурацию, заголовки и произвольный stderr. Наружу — только словарь причин.
export function mcpReason(message: string) {
  if (/ENOENT|not found/i.test(message)) return "Программа сервера не найдена";
  if (/401|403|unauthori|authenticat/i.test(message)) return "Проверь вход и права доступа";
  if (/ECONNREFUSED/i.test(message)) return "Сервер отклонил соединение";
  if (/timeout|timed out/i.test(message)) return "Сервер не ответил вовремя";
  if (/closed|disconnect|exited/i.test(message)) return "Соединение прервано";
  return "Сервер не подключился. Проверь настройки MCP";
}

export function mcpRows(list: Awaited<ReturnType<EngineLive["mcpServerStatus"]>>) {
  return list.map((s) => ({
    name: s.name, status: s.status,
    why: s.status === "failed" ? mcpReason(s.error ?? "") : undefined,
  }));
}

const paid = /^(fast|fast-mode|ultrareview|ultra-review|boost|credits|usage-credits|extra-usage)$/i;
const blocked = (name: string) => paid.test(name) ? "Закрыто · возможна доплата" : "Закрыто · команда не проверена";
const compact = { name: "compact", about: "Сжать разговор", put: "/compact " };

const slashName = (text: string) => /^\s*\/([\w.:-]+)(?=\s|$)/.exec(text)?.[1];
const review = (name: string) => name.toLowerCase() === "code-review";

/** Похожий на команду путь или фраза остаётся текстом, даже если у программы есть одноимённая команда. */
export function literalSlash(text: string, cwd: string, worker: boolean, off: () => readonly string[]) {
  if (!/^\s*\//.test(text)) return false;
  const name = slashName(text);
  if (!name) return true;
  if (review(name)) return false;
  return !worker || !commandsFor(cwd, true, off()).some(c => c.name === name);
}

export function checkSlash(text: string) {
  const name = slashName(text);
  if (!name) return;
  if (paid.test(name) || (review(name) && /(?:^|[\s="'-])ultra(?:[\s"']|$)/i.test(text)))
    throw fail(blocked("ultrareview"), 400);
  if (name === "compact") throw fail("Сжимай отдельным сообщением в открытом запуске", 400);
}

export async function sessionCommands(run: Run | undefined, local: Command[]) {
  const list = new Map(local.map(c => [c.name, paid.test(c.name) ? { ...c, put: "", blocked: blocked(c.name) } : c]));
  const can = run?.view().can ?? [];
  let note: string | undefined;
  if (run && can.includes("supportedCommands")) {
    const answer = await run.live(q => q.supportedCommands?.());
    if ("no" in answer) note = answer.no;
    else for (const row of answer.ok) {
      const name = row.name;
      if (!/^[\w.:-]+$/.test(name) || list.has(name)) continue;
      list.set(name, { name, about: redact(row.description).slice(0, 300),
        ...(review(name) ? { put: `/${name} ` } : { put: "", blocked: blocked(name) }) });
    }
  }
  if (can.includes("compact")) list.set("compact", compact);
  return { commands: [...list.values()], note };
}
