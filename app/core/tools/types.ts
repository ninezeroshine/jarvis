// Каталог инструментов ядра: описание, схема входа, права и обработчик каждого инструмента живут здесь, а не внутри
// встроенного сервера Agent SDK. Из каталога ядро собирает сервер для Claude (tools/sdk.ts) и объявления для программы
// другого движка (engines/coretools.ts). Права роли проверяет обработчик каталога (callTool), а не только список
// инструментов в подсказке модели.
import type { ZodRawShape, z } from "zod";
import type { Control } from "../control.ts";
import type { Lead } from "../lead.ts";
import type { Run } from "../runner.ts";

/**
 * Кому инструмент: lead — любому ведущему (Джарвису и помощнику), senior — только старшему (Джарвису), worker —
 * исполнителю, all — каждому. Старшие инструменты помощнику не выдаются, а прямой вызов мимо списка ядро отклоняет (callTool).
 */
export type ToolScope = "lead" | "senior" | "worker" | "all";

/** Часть результата инструмента в формате MCP: текст или картинка (attachment). */
export type ToolContent = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/**
 * Настоящий результат обработчика. ok: false — отказ или ошибка, text говорит модели почему. content — богатый ответ
 * (картинка вложения); тогда текст для модели — в нём.
 */
export type ToolResult = { ok: boolean; text: string } | { ok: boolean; content: ToolContent[] };

/**
 * Что ядро даёт обработчикам инструментов: узкий срез Control. Новый член — сознательное решение: каталог знает о ядре
 * только перечисленное здесь.
 */
export type ToolHost = Pick<
  Control,
  | "d"
  | "engines"
  | "catalog"
  | "roles"
  | "leads"
  | "res"
  | "keys"
  | "draftDesk"
  | "get"
  | "jarvis"
  | "emitRuns"
  | "getSettings"
  | "tasksFile"
  | "dispatchRun"
  | "foreignWorker"
  | "limitBlocked"
  | "limitWords"
  | "morningEngineProblem"
  | "morningTopWords"
  | "sendWorker"
  | "waitWords"
  | "stopRun"
  | "pauseWorker"
  | "alarms"
  | "projectFacts"
  | "specMissing"
  | "findSpec"
  | "findProject"
  | "similar"
  | "checked"
  | "canReadAttachment"
  | "browserFor"
  | "mcpAsk"
  | "addProposal"
  | "openSurvey"
  | "makeSpec"
  | "reportProblem"
>;

/** Контекст вызова: кто зовёт и откуда. Всё здесь проверило ядро, модель ничего из этого не передаёт. */
export interface ToolCtx {
  /** Запуск, из которого пришёл вызов. */
  run: Run;
  /** Чей разговор: у ведущего — он сам (у утреннего обхода — Джарвис), у исполнителя — его ведущий или null. */
  lead: Lead | null;
  /** Вызов из утреннего обхода: владельца рядом нет. */
  morning: boolean;
  /** Отмена вызова: программа оборвала ход или запуск остановлен. */
  signal: AbortSignal;
  /** ID вызова: у SDK — запроса MCP, у моста — вызова в канале ядра (core/tools/pipe.ts). */
  callId: string;
  host: ToolHost;
}

/** Контекст инструмента ведущего: ведущий есть всегда. */
export type LeadCtx = ToolCtx & { lead: Lead };

/** Поля входа инструмента — набор схем zod, как у tool() Agent SDK. */
export type Shape = ZodRawShape;

export interface JarvisTool<S extends Shape = Shape, C extends ToolCtx = ToolCtx> {
  name: string;
  /** Описание для модели. Функция — когда оно зависит от подключённого (консультанты, черновики). */
  description: string | ((host: ToolHost) => string);
  /** Поля входа (zod): ими SDK и движок другой программы проверяют и приводят вход до вызова. */
  shape: S;
  scope: ToolScope;
  /**
   * Утренний обход. true — инструмент работает в нём (ограничения, зависящие от входа, держит обработчик); строка —
   * ядро отказывает в обходе этим текстом, не зовя обработчик.
   */
  morning: true | string;
  run(args: z.infer<z.ZodObject<S>>, ctx: C): Promise<ToolResult>;
}

/** Объявить инструмент: тип входа обработчика выводится из shape. */
export const defineTool = <S extends Shape, C extends ToolCtx = LeadCtx>(t: JarvisTool<S, C>): JarvisTool<S, C> => t;

/** Удачный результат и отказ — строкой. */
export const done = async (text: string): Promise<ToolResult> => ({ ok: true, text });
export const no = async (text: string): Promise<ToolResult> => ({ ok: false, text });

/** Отказ старшего инструмента не старшему ведущему: тот же текст у сервера и у политики ведущего (jarvisGate). */
export const SENIOR_ONLY =
  "Общие настройки, статусы проектов и улучшения самого Jarvis ведёт Джарвис или владелец, а не помощник. Скажи владельцу, что предлагаешь.";

/**
 * Вызов инструмента каталога: права роли, утренний обход, затем обработчик. Единственный путь к обработчику — им идут
 * и встроенный сервер SDK, и объявления для программы другого движка.
 */
export async function callTool<S extends Shape, C extends ToolCtx>(t: JarvisTool<S, C>, args: z.infer<z.ZodObject<S>>, ctx: C): Promise<ToolResult> {
  if (t.scope === "senior" && !ctx.lead?.senior) return { ok: false, text: SENIOR_ONLY };
  if (t.scope !== "all" && (t.scope === "worker" ? ctx.run?.kind === "jarvis" : !ctx.lead)) return { ok: false, text: "Этот инструмент — не для твоей роли." };
  if (ctx.morning && t.morning !== true) return { ok: false, text: t.morning };
  return t.run(args, ctx);
}
