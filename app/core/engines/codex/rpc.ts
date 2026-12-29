// Разговор с сервером протокола Codex (app-server): JSON-RPC по строке на сообщение. Транспорт — общий клиент
// строк JSON (core/engines/antigravity/acp.ts): он собирает строку из разорванных кусков stdout и отказывает всем
// ожидающим запросам, когда процесс вышел. Здесь — только белый список методов, которые Jarvis вообще шлёт программе.
import type { ChildProcess } from "node:child_process";
import { Acp } from "../antigravity/acp.ts";

/**
 * Запросы Jarvis к программе. Списка вне этих имён нет: метод не из списка не уходит в процесс вовсе. Вне списка
 * намеренно остаются account/rateLimitResetCredit/consume (тратит кредит сброса лимита) и
 * account/sendAddCreditsNudgeEmail (письмо о покупке кредитов) — проверка в core/checks/codex-run.ts.
 * Новый метод — строкой сюда, со сверкой по схеме программы (`codex app-server generate-ts`). Разговор (session.ts):
 * thread/start и thread/resume, turn/start, turn/steer (сообщение посреди хода), turn/interrupt — сверены по схеме 0.177.3;
 * mcpServerStatus/list — только чтение: поднят ли у разговора мост инструментов ядра (ведущий, фаза 7).
 */
export const METHODS = [
  "initialize",
  "account/read",
  "model/list",
  "account/rateLimits/read",
  "windowsSandbox/readiness",
  "account/login/start",
  "account/login/cancel",
  "thread/start",
  "thread/resume",
  "turn/start",
  "turn/steer",
  "turn/interrupt",
  "mcpServerStatus/list",
  "thread/compact/start",
  // только чтение: перехват ядра у разговора исполнителя включён и доверен (hookProblem в session.ts)
  "hooks/list",
] as const;
export type Method = (typeof METHODS)[number];

/** Уведомления Jarvis программе. */
const NOTICES = ["initialized"] as const;

/** Страниц каталога моделей не больше: программа, которая отдаёт их по кругу, не держит ядро вечно. */
const PAGES_MAX = 20;

/** Каталог моделей (model/list) до последней страницы. Сбой любой страницы и страница без списка — сбой всего: неполный каталог скрыл бы модели. */
export async function listModels(rpc: Pick<CodexRpc, "call">, timeoutMs?: number): Promise<{ data: unknown[] }> {
  const data: unknown[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < PAGES_MAX; page++) {
    const r: Record<string, unknown> | null = await rpc.call("model/list", { limit: 100, ...(cursor ? { cursor } : {}) }, timeoutMs);
    if (!Array.isArray(r?.data)) throw new Error("каталог моделей Codex пришёл не полностью: в ответе нет списка");
    if (r.nextCursor != null && typeof r.nextCursor !== "string") throw new Error("Codex не назвал следующую страницу каталога");
    data.push(...r.data);
    cursor = typeof r.nextCursor === "string" && r.nextCursor ? r.nextCursor : null;
    if (!cursor) return { data };
  }
  throw new Error("каталог моделей Codex не кончается: последней страницы нет");
}

export interface RpcHandlers {
  notify(method: string, params: Record<string, unknown>): void;
  /**
   * Встречный запрос программы (одобрение действия). Что вернул обработчик, уходит ответом; бросил — ошибка протокола.
   * Нет обработчика (служебный процесс карточки) — на любой запрос отказ протокола.
   */
  request?(method: string, params: Record<string, unknown>, id: unknown): Promise<unknown>;
  /** Процесс вышел или не создался. stderr — хвост его потока ошибок. */
  exit(code: number | null, stderr: string): void;
}

export class CodexRpc {
  private readonly acp: Acp;

  constructor(child: ChildProcess, on: RpcHandlers) {
    this.acp = new Acp(child, {
      request: (method, params, id) => (on.request ? on.request(method, params, id) : Promise.reject(new Error("not supported"))),
      notify: (method, params) => on.notify(method, params),
      exit: (code, err) => on.exit(code, err),
    });
  }

  get pid(): number | undefined {
    return this.acp.pid;
  }

  call<T = Record<string, unknown>>(method: Method, params: unknown, timeoutMs = 30e3): Promise<T> {
    // Проверка во время работы, а не только типом: имя приходит и из строк, которые тип не держит
    if (!(METHODS as readonly string[]).includes(method)) return Promise.reject(new Error(`метод ${String(method).slice(0, 60)} Jarvis программе Codex не шлёт`));
    return this.acp.request<T>(method, params, timeoutMs);
  }

  notice(method: (typeof NOTICES)[number]): void {
    this.acp.notify(method);
  }

  /** Конец ввода: сервер протокола выходит сам. */
  end(): void {
    this.acp.end();
  }
}
