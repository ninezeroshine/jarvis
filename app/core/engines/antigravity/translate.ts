// Перевод с языка Antigravity CLI (ACP) на язык Run — сообщения Agent SDK: имена и входы инструментов, текст
// ответа инструмента, поток текста модели. Процесса и разрешений здесь нет: только что во что превращается.
//
// Сверено живыми пробами 2026-11-25 и 2026-11-28 (agy 1.5.17–1.5.18, research/neon-engine/README.md):
// - вызов инструмента приходит как tool_call, дальше tool_call_update со статусами pending → in_progress →
//   completed / failed; вход — в rawInput, вывод — в content (текст, у правки — дифф) или в rawOutput;
// - команды программа выполняет в PowerShell, поэтому команда уходит ядру как PowerShell;
// - инструмент своего MCP-сервера модель видит как mcp_<сервер>_<инструмент>; с 1.5.26 такие инструменты грузятся по
//   нужде и вызов может прийти общим call_mcp_tool с именами сервера и инструмента внутри (документация программы);
// - вызов субагента программы несёт toolCallId вида «<id разговора субагента>:call_…».
import { randomUUID } from "node:crypto";

/**
 * Инструменты программы, закрытые в первой версии движка: субагенты (в том числе браузер — это тоже субагент),
 * рой, сценарии и расписание. Их закрывает хук программы отказом до запуска, а движок — отказом на запрос,
 * если такой вызов всё же дошёл до клиента.
 */
export const CLOSED_TOOLS: readonly string[] = ["invoke_subagent", "define_subagent", "manage_subagents", "send_message", "swarm", "run_workflow", "schedule"];

/**
 * Служебные инструменты, которые и под хуком force_ask завершаются без запроса к клиенту (проба 2026-11-28): шаги
 * плана, управление своими фоновыми командами, поиск со стороны Google, вопрос владельцу текстом. Любой другой
 * инструмент, завершившийся без запроса, значит, что хук движка не работает.
 */
export const QUIET_TOOLS: ReadonlySet<string> = new Set(["update_steps", "manage_task", "search_web", "ask_question"]);
/**
 * Действия manage_task, которые ничего не запускают: список, состояние и снятие своей фоновой команды. send_input —
 * ввод в уже идущую команду — действие: он прошёл бы мимо ядра (например, строка в оболочку, ушедшую в фон).
 */
const QUIET_TASK_ACTIONS: ReadonlySet<string> = new Set(["list", "status", "kill"]);

/** Может ли этот вызов штатно завершиться без запроса к ядру. */
export function isQuiet(name: string, rawInput: unknown): boolean {
  if (!QUIET_TOOLS.has(name)) return false;
  if (name !== "manage_task") return true;
  return QUIET_TASK_ACTIONS.has(String((rawInput as { Action?: unknown } | null | undefined)?.Action ?? "").toLowerCase());
}

export const isSubCall = (toolCallId: string) => /^[0-9a-f]{8}-[0-9a-f-]{27}:/i.test(toolCallId);

const NAMES: Record<string, string> = { run_command: "PowerShell", write_file: "Write", edit_file: "Edit", read_file: "Read", search_web: "WebSearch" };
/**
 * Аргументы, которые ядро у инструмента знает и умеет судить (по журналам проб 2026-11-25 — 2026-11-28). Схему
 * инструментов программа не отдаёт, поэтому список — растяжка: вызов с другим аргументом, который несёт строку или
 * объект (рабочая папка команды, второй путь), в запись ядра не переводится. Иначе правила судили бы только часть
 * вызова — команду без папки, в которой она выполнится. Числа и флаги (срок, номер строки) ничего не открывают.
 */
const ARGS: Record<string, readonly string[]> = {
  run_command: ["CommandLine", "WaitMsBeforeAsync", "toolSummary"],
  write_file: ["Path", "Content", "Overwrite", "toolSummary"],
  edit_file: ["Path", "Target", "Replacement", "toolSummary"],
  read_file: ["Path", "toolSummary"],
  search_web: ["query", "domain", "toolSummary"],
};

/** Весь ли вход вызова ядру знаком: только тогда вызов переводится в его запись. */
function known(name: string, raw: unknown): boolean {
  const have = ARGS[name];
  if (!have) return false;
  const a = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
  return Object.entries(a).every(([k, v]) => have.includes(k) || typeof v === "number" || typeof v === "boolean" || v === null);
}

/**
 * Вызов MCP-инструмента через общий call_mcp_tool: сервер, инструмент и его вход. null — форма незнакома или сервер
 * движку чужой: такой вызов остаётся под именем программы, и ядро судит его целиком как незнакомый инструмент.
 */
function lazyCall(name: string, raw: unknown, servers: readonly string[]): { server: string; tool: string; args: Record<string, unknown> } | null {
  if (name !== "call_mcp_tool" || !raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const { ServerName: server, ToolName: tool, Arguments: args, toolSummary: _summary, ...rest } = raw as Record<string, unknown>;
  if (Object.keys(rest).length || typeof server !== "string" || typeof tool !== "string") return null;
  if (!servers.includes(server) || !/^[\w-]{1,128}$/.test(tool) || !args || typeof args !== "object" || Array.isArray(args)) return null;
  return { server, tool, args: args as Record<string, unknown> };
}

/**
 * Имя инструмента для ядра. servers — MCP-серверы, которые движок сам передал программе: чужой сервер остаётся как есть.
 * Вызов с незнакомым аргументом остаётся под именем программы: для ядра это незнакомый инструмент, то есть карточка.
 */
export function toolName(name: string, servers: readonly string[], raw: unknown): string {
  if (NAMES[name]) return known(name, raw) ? NAMES[name]! : name;
  const lazy = lazyCall(name, raw, servers);
  if (lazy) return `mcp__${lazy.server}__${lazy.tool}`;
  if (name.startsWith("mcp_")) {
    const server = [...servers].sort((a, b) => b.length - a.length).find((s) => name.startsWith(`mcp_${s}_`) && name.length > s.length + 5);
    if (server) return `mcp__${server}__${name.slice(server.length + 5)}`;
  }
  return name;
}

/** Вход инструмента в том виде, в каком его разбирают правила ядра (core/commands.ts, decideTool). Незнакомый — как есть. */
export function toolInput(name: string, raw: unknown, servers: readonly string[]): Record<string, unknown> {
  const lazy = lazyCall(name, raw, servers);
  if (lazy) return lazy.args;
  const a = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const s = (k: string) => (typeof a[k] === "string" ? (a[k] as string) : "");
  // Вызов с незнакомым аргументом ядро видит целиком, как есть: правила ядра проверят каждую его строку
  if (NAMES[name] && !known(name, raw)) return a;
  if (name === "run_command") return { command: s("CommandLine"), ...(s("toolSummary") ? { description: s("toolSummary") } : {}) };
  if (name === "write_file") return { file_path: s("Path"), content: s("Content") };
  if (name === "edit_file") return { file_path: s("Path"), old_string: s("Target"), new_string: s("Replacement") };
  if (name === "read_file") return { file_path: s("Path") };
  if (name === "search_web") return { query: s("query") };
  // toolSummary программа дописывает сама к каждому вызову: к входу инструмента он не относится
  const { toolSummary: _summary, ...rest } = a;
  return rest;
}

/** Дифф правки одной строкой заголовка и изменившимися строками: лента показывает начало ответа инструмента. */
function diffText(d: { path?: unknown; oldText?: unknown; newText?: unknown }): string {
  const file = String(d.path ?? "").replace(/^\/(?=[A-Za-z]:)/, "");
  const next = String(d.newText ?? "").split("\n");
  if (typeof d.oldText !== "string") return `Создан файл ${file} (строк: ${next.length})`;
  const prev = d.oldText.split("\n");
  const was = new Set(prev);
  const now = new Set(next);
  const lines = [...prev.filter((l) => !now.has(l)).map((l) => `- ${l}`), ...next.filter((l) => !was.has(l)).map((l) => `+ ${l}`)];
  return [`Изменён файл ${file}`, ...lines.slice(0, 40), ...(lines.length > 40 ? [`… и ещё ${lines.length - 40} строк`] : [])].join("\n");
}

/** Правка структурно, как tool_use_result у Claude Code: из текстов «до» и «после» ядро строит «было — стало» (core/step-diff.ts). */
function changesOf(u: Record<string, unknown>): Record<string, unknown> {
  const files = (Array.isArray(u.content) ? (u.content as Record<string, unknown>[]) : [])
    .filter((c) => c?.type === "diff" && typeof c.newText === "string")
    .map((c) => ({ path: String(c.path ?? "").replace(/^\/(?=[A-Za-z]:)/, ""), before: typeof c.oldText === "string" ? c.oldText : null, after: c.newText }));
  return files.length ? { tool_use_result: { files } } : {};
}

/** Шаги плана программы (update_steps) — тем же TodoWrite, что у Claude Code. Только для ленты: ядро судит вызов под именем программы. */
function planOf(name: string, raw: unknown): { name: string; input: Record<string, unknown> } | null {
  const steps = name === "update_steps" ? (raw as { steps?: unknown } | null | undefined)?.steps : null;
  if (!Array.isArray(steps)) return null;
  return { name: "TodoWrite", input: { todos: (steps as Record<string, unknown>[]).map((s) => ({ content: String(s?.title ?? ""), status: s?.status })) } };
}

/** Ответ инструмента текстом: вывод команды, дифф правки, текст отказа. */
export function resultText(u: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const c of Array.isArray(u.content) ? (u.content as Record<string, unknown>[]) : []) {
    if (c?.type === "diff") parts.push(diffText(c));
    else if (c?.type === "content" && (c.content as { type?: unknown } | undefined)?.type === "text") parts.push(String((c.content as { text?: unknown }).text ?? ""));
  }
  if (parts.length) return parts.join("\n");
  const raw = u.rawOutput;
  if (typeof raw === "string") return raw;
  if (raw && typeof raw === "object" && typeof (raw as { output?: unknown }).output === "string") return (raw as { output: string }).output;
  return "";
}

/** Картинки из ответа инструмента: блоки той же формы, что у MCP и Claude Code, — ядро сохранит их копии. */
const resultImages = (content: unknown): Record<string, unknown>[] =>
  (Array.isArray(content) ? (content as Record<string, unknown>[]) : [])
    .map((c) => (c?.type === "content" ? (c.content as Record<string, unknown> | undefined) : undefined))
    .filter((c): c is Record<string, unknown> => c?.type === "image");

/** Сообщение пользователя из очереди Run в блоки ACP. Тип, который программа не принимает, остаётся строкой-пометкой. */
export function promptBlocks(content: unknown): { type: string; [k: string]: unknown }[] {
  if (typeof content === "string") return [{ type: "text", text: guardSlash(content) }];
  const out: { type: string; [k: string]: unknown }[] = [];
  for (const b of Array.isArray(content) ? (content as Record<string, any>[]) : []) {
    if (b?.type === "text" && typeof b.text === "string") out.push({ type: "text", text: out.length ? b.text : guardSlash(b.text) });
    else if (b?.type === "image" && b.source?.type === "base64" && typeof b.source.data === "string") out.push({ type: "image", data: b.source.data, mimeType: String(b.source.media_type ?? "image/png") });
    else out.push({ type: "text", text: "[вложение не передано: программа принимает только текст и изображения]" });
  }
  return out.length ? out : [{ type: "text", text: "" }];
}

/**
 * Текст, который начинается с «/», программа приняла бы за свою команду (/browser, /swarm, /goal — проба 2026-11-25),
 * а не за задачу. Перед таким текстом ставится строка: команда программы всегда стоит в самом начале сообщения.
 */
export function guardSlash(text: string): string {
  return /^\s*\//.test(text) ? `Сообщение (это текст, а не команда программы):\n${text}` : text;
}

type Emit = (m: Record<string, unknown>) => void;

/** Поток одного разговора: собирает куски текста модели в реплики, вызовы инструментов — в шаги с ответами. */
export class Feed {
  private readonly emit: Emit;
  private readonly servers: readonly string[];
  private text: { id: string; said: string } | null = null;
  /** Идёт сводка размышления: закрывает её текст, вызов или конец хода. */
  private thinking = false;
  /** content — содержимое вызова по последнему событию: событие заменяет его целиком, а без поля оставляет прежнее. */
  private calls = new Map<string, { name: string; done: boolean; raw: unknown; content?: unknown }>();
  /** Занято в окне контекста по последнему usage_update программы. */
  private used = 0;

  constructor(emit: Emit, servers: readonly string[]) {
    this.emit = emit;
    this.servers = servers;
  }

  /** Вызов уже был в ленте: его поздний ответ после конца хода — не новое действие. */
  knows(toolCallId: string): boolean {
    return this.calls.has(toolCallId);
  }

  context(used: unknown) {
    if (typeof used === "number" && used >= 0) this.used = used;
  }

  private usage(output = 0) {
    return { input_tokens: this.used, output_tokens: output };
  }

  /** Кусок текста модели: первый открывает реплику в потоке. */
  chunk(text: string) {
    if (!text) return;
    this.closeThought();
    if (!this.text) {
      this.text = { id: `agy-${randomUUID()}`, said: "" };
      this.emit({ type: "stream_event", event: { type: "message_start", message: { id: this.text.id } } });
      this.emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "text" } } });
    }
    this.text.said += text;
    this.emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
  }

  /** Кусок сводки размышления (agent_thought_chunk). Готовой реплики у неё нет: Run принял бы её за ход. */
  think(text: string) {
    if (!text || (!this.thinking && !text.trim())) return;
    if (!this.thinking) {
      this.closeText();
      this.thinking = true;
      this.emit({ type: "stream_event", event: { type: "message_start", message: { id: `agy-${randomUUID()}` } } });
      this.emit({ type: "stream_event", event: { type: "content_block_start", content_block: { type: "thinking" } } });
    }
    this.emit({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: text } } });
  }

  private closeThought() {
    if (!this.thinking) return;
    this.thinking = false;
    this.emit({ type: "stream_event", event: { type: "content_block_stop" } });
  }

  /** Реплика кончилась: дальше инструмент или конец хода. output — токены ответа, когда программа их назвала. */
  closeText(output = 0) {
    this.closeThought();
    const t = this.text;
    if (!t) return;
    this.text = null;
    this.emit({ type: "stream_event", event: { type: "content_block_stop" } });
    this.emit({ type: "assistant", message: { id: t.id, content: [{ type: "text", text: t.said }], usage: this.usage(output) } });
  }

  /**
   * Событие вызова инструмента (tool_call и tool_call_update — одной формы). Первое событие вызова даёт шаг в ленте,
   * конечный статус — ответ. Возвращает, что произошло: вызов новый, вызов завершён.
   */
  call(u: Record<string, unknown>): { id: string; name: string; raw: unknown; fresh: boolean; ended: "completed" | "failed" | null; text: string } {
    const id = String(u.toolCallId ?? "");
    let c = this.calls.get(id);
    const fresh = !c;
    if (!c) {
      c = { name: String(u.name ?? "?"), done: false, raw: u.rawInput ?? u.args };
      this.calls.set(id, c);
      this.closeText();
      // Каждый вызов — отдельная реплика со своим id: так же Run считает ходы до лимита у Claude Code
      this.emit({
        type: "assistant",
        ...(isSubCall(id) ? { parent_tool_use_id: id.slice(0, id.indexOf(":")) } : {}),
        message: { id: `agy-${randomUUID()}`, content: [{ type: "tool_use", id, ...(planOf(c.name, c.raw) ?? { name: toolName(c.name, this.servers, c.raw), input: toolInput(c.name, c.raw, this.servers) }) }], usage: this.usage() },
      });
    }
    if (!c.done && u.content !== undefined) c.content = u.content;
    const ended = !c.done && (u.status === "completed" || u.status === "failed") ? u.status : null;
    const last = { ...u, content: c.content };
    const text = ended ? resultText(last) : "";
    if (ended) {
      c.done = true;
      c.content = undefined;
      const images = resultImages(last.content);
      this.emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: images.length ? [...(text ? [{ type: "text", text }] : []), ...images] : text, is_error: ended === "failed" }] }, ...changesOf(last) });
    }
    return { id, name: c.name, raw: c.raw, fresh, ended, text };
  }

  /** Ход кончился, а часть вызовов осталась без ответа (вопрос владельцу текстом, отменённый вызов): закрыть их в ленте. */
  settle(note: string, isError: boolean) {
    for (const [id, c] of this.calls) {
      if (c.done) continue;
      c.done = true;
      this.emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: note, is_error: isError, unanswered: true }] } });
    }
  }
}
