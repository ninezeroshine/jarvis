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
  /** Переключатели запуска (id режимов); не названы — те, что владелец поставил роли. */
  modes?: string[];
  /** Скорость первого хода; не названа — обычная. */
  speed?: "fast";
  own?: boolean;
  fallbacks?: string[];
  mcp?: string[];
  browser?: boolean;
  attachments?: string[];
  /** Запуск продолжает сессию из истории (core/resume.ts): сколько токенов перечитает первый ход; null — неизвестно. */
  resumes?: { tokens: number | null };
}

export interface WorkerDecision {
  /** Что просили: названная модель или модель роли, как она записана. */
  requested: string;
  model: string;
  effort: Effort | null;
  /** Переключатели, с которыми пойдёт запуск. */
  on: string[];
  /** Почему переключатель, который владелец поставил роли, здесь не включится; пусто — таких нет. */
  onLost: string;
  why: string;
  approval: string | null;
}

// Связь живёт только внутри процесса. При неудаче turn/steer проверка остаётся с исходным сообщением
// до turn/start. В запрос к провайдеру функция и сведения о разрешениях не попадают.
export type AdmissionCheck = (pct?: number, during?: boolean) => string | null;
const checks = new WeakMap<SDKUserMessage, AdmissionCheck>();

export function guardedMessage(message: SDKUserMessage, check?: AdmissionCheck): SDKUserMessage {
  if (check) checks.set(message, check);
  return message;
}

export function turnProblem(messages: readonly SDKUserMessage[], pct?: number, during = false): string | null {
  for (const message of messages) {
    const why = checks.get(message)?.(pct, during);
    if (why) return why;
  }
  return null;
}
