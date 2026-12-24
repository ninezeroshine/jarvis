// Решение по конкретному запуску. Условные разрешения живут только до передачи одного сообщения и не сериализуются.
import type { SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { WorkerRole } from "./run-types.ts";
import type { Effort } from "./effort.ts";

export interface WorkerRequest {
  /** Имя или ссылка на уровень; пусто — модель роли этого запуска (core/role-desk.ts). */
  model: string;
  mode: string;
  lead?: string;
  role?: WorkerRole | null;
  effort?: string | null;
  own?: boolean;
  fallbacks?: string[];
  mcp?: string[];
  browser?: boolean;
  attachments?: string[];
}

export interface WorkerDecision {
  /** Что просили: названная модель или модель роли, как она записана. */
  requested: string;
  model: string;
  effort: Effort | null;
  why: string;
  approval: string | null;
}

// Связь живёт только внутри процесса. При неудаче turn/steer проверка остаётся с исходным сообщением
// до turn/start. В запрос к провайдеру функция и сведения о разрешениях не попадают.
const checks = new WeakMap<SDKUserMessage, (pct?: number) => string | null>();

export function guardedMessage(message: SDKUserMessage, check?: (pct?: number) => string | null): SDKUserMessage {
  if (check) checks.set(message, check);
  return message;
}

export function turnProblem(messages: readonly SDKUserMessage[], pct?: number): string | null {
  for (const message of messages) {
    const why = checks.get(message)?.(pct);
    if (why) return why;
  }
  return null;
}
