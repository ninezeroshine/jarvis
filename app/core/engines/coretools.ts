// Инструменты ядра живут в процессе ядра как встроенный MCP-сервер Agent SDK, собранный из каталога (core/tools/).
// Движку другой программы такой сервер не поднять: ему нужны объявления инструментов и способ вызвать их. Здесь то и
// другое лежит рядом с сервером, явным списком, — чтобы движок не лез во внутренние поля чужой библиотеки и не знал о
// каталоге ядра. Программа получает их через мост (engines/bridge.mjs) и канал ядра (core/tools/pipe.ts).
import type { z } from "zod";

/** Часть результата в формате MCP: текст или картинка. */
export type CoreContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/** Настоящий результат обработчика для программы: ok: false — отказ или ошибка, причина — в тексте. */
export interface CoreResult {
  ok: boolean;
  content: CoreContent[];
}

export interface CoreTool {
  name: string;
  description: string;
  /** Схема входа: ею канал проверяет и приводит вход до вызова, как это делает Agent SDK. */
  schema: z.ZodType<Record<string, unknown>>;
  /**
   * Сделать дело: обработчик каталога с проверкой прав роли. Текст уже прошёл маскировку значений хранилища.
   * signal — отмена вызова (ход оборван, запуск остановлен), callId — ID вызова для журнала.
   */
  run(args: Record<string, unknown>, call: { signal: AbortSignal; callId: string }): Promise<CoreResult> | CoreResult;
}

const declared = new WeakMap<object, CoreTool[]>();

/** Объявить инструменты встроенного сервера ядра. server — тот же объект, что уходит запуску в mcpServers. */
export function declareCoreTools<T extends object>(server: T, tools: CoreTool[]): T {
  declared.set(server, tools);
  return server;
}

/** Инструменты, объявленные для этого сервера; null — сервер не ядра. */
export function coreToolsOf(server: unknown): CoreTool[] | null {
  return (server && typeof server === "object" ? declared.get(server) : undefined) ?? null;
}

/** Текст результата одной строкой: для журнала и отказов. */
export const coreText = (r: CoreResult): string => r.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
