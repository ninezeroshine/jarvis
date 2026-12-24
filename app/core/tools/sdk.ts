// Встроенный сервер Agent SDK для Claude, собранный из каталога инструментов (tools/types.ts). Сервер — только транспорт:
// вход проверяет SDK по схеме инструмента, права и обработчик — callTool каталога. Рядом с сервером — объявления тех же
// инструментов для движка другой программы (engines/coretools.ts).
import { randomUUID } from "node:crypto";
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { declareCoreTools, type CoreTool } from "../engines/coretools.ts";
import { maskVault } from "../redact.ts";
import { callTool, type JarvisTool, type Shape, type ToolCtx, type ToolHost, type ToolResult } from "./types.ts";

/** Что ядро знает о вызове до обработчика: всё, кроме отмены и ID, которые даёт транспорт. */
export type CtxBase<C extends ToolCtx> = Omit<C, "signal" | "callId">;

/** Сигнал и ID вызова из запроса MCP; у вызова мимо SDK (проверки) их нет — сигнал, который не сработает, и новый ID. */
function callMeta(extra: unknown): { signal: AbortSignal; callId: string } {
  const e = (extra && typeof extra === "object" ? extra : {}) as { signal?: unknown; requestId?: unknown };
  return {
    signal: e.signal instanceof AbortSignal ? e.signal : new AbortController().signal,
    callId: typeof e.requestId === "string" || typeof e.requestId === "number" ? String(e.requestId) : randomUUID(),
  };
}

/**
 * Результат в формате MCP. Текст проходит маскировку значений хранилища: live_state и search_sessions несут текст из
 * истории. Отказ (ok: false) уходит модели обычным текстом, как и раньше: причину она читает в нём.
 */
function mcpResult(r: ToolResult) {
  return { content: "text" in r ? [{ type: "text" as const, text: maskVault(r.text) }] : r.content };
}

/**
 * Сервер SDK из набора инструментов каталога. ctx — контекст вызова, считается в момент вызова (запуск собирается после
 * сервера). readOnly — подсказка readOnlyHint всем инструментам сервера: инструменты исполнителя в проекте ничего не
 * меняют, и режим plan не принимает вызов за правку. У ведущего подсказок нет: каждый его вызов видит политика ведущего.
 */
export function sdkServer<C extends ToolCtx>(name: string, host: ToolHost, tools: JarvisTool<Shape, C>[], ctx: () => CtxBase<C>, o: { readOnly?: boolean } = {}) {
  const describe = (t: JarvisTool<Shape, C>) => (typeof t.description === "function" ? t.description(host) : t.description);
  const server = createSdkMcpServer({
    name,
    version: "1.1.0",
    tools: tools.map((t) =>
      tool(
        t.name,
        describe(t),
        t.shape,
        async (args, extra) => mcpResult(await callTool(t, args as never, { ...ctx(), ...callMeta(extra) } as C)),
        o.readOnly ? { annotations: { readOnlyHint: true } } : undefined,
      ),
    ),
  });
  // Те же инструменты для движка другой программы: встроенный сервер ей не поднять, и вызов приходит через мост и канал
  // ядра (core/tools/pipe.ts) к тому же обработчику каталога, с той же маскировкой. По этому же списку запуск знает,
  // что ему дано (факты политики ownerServer и ownerProblem в core/runner.ts).
  const declared: CoreTool[] = tools.map((t) => ({
    name: t.name,
    description: describe(t),
    schema: z.object(t.shape) as unknown as CoreTool["schema"],
    run: async (args, call) => {
      const r = await callTool(t, args as never, { ...ctx(), ...call } as C);
      return { ok: r.ok, content: mcpResult(r).content };
    },
  }));
  return declareCoreTools(server, declared);
}
