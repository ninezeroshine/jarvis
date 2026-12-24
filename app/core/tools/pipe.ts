// Канал инструментов ядра для программ других движков (Antigravity, Codex). Программа поднимает мост
// (engines/bridge.mjs) своим MCP-сервером по stdio; мост ходит сюда по именованному каналу Windows (на других системах —
// сокет во временной папке) с одноразовым ключом запуска. Сетевого порта нет, HTTP API панели агентам не открывается.
// Тот же мост в режиме gate — хук preToolUse исполнителя Codex: операция gate отдаёт вход хука решению запуска.
//
// На вызов: ключ жив → инструмент в наборе запуска → вход по схеме → решение ядра (decideTool запуска: политика,
// карточка владельца) → обработчик каталога (права роли — callTool) → настоящий результат. Ключ отзывает адаптер, когда
// запуск кончается; отозванный и чужой ключ — отказ без вызова.
import { randomBytes, randomUUID } from "node:crypto";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import type { CoreResult, CoreTool } from "../engines/coretools.ts";

/** Переменные окружения моста: имя канала и ключ запуска. Без префикса JARVIS_: окружение исполнителя его не несёт. */
export const PIPE_VAR = "ENGINE_TOOLS_PIPE";
export const TOKEN_VAR = "ENGINE_TOOLS_TOKEN";
/** Мост — скрипт node без зависимостей: его запускает программа, а не ядро. */
export const BRIDGE = path.join(import.meta.dirname, "..", "engines", "bridge.mjs");
/** Самая длинная строка запроса: вход инструмента с вложениями тоже укладывается, мусор без конца строки — нет. */
const LINE_MAX = 8 << 20;

/** Решение ядра по вызову — тот же canUseTool, которым запуск решает любой инструмент. */
export type PipeDecision = { behavior: "allow"; updatedInput?: Record<string, unknown> } | { behavior: "deny"; message: string };

export interface PipeOpen {
  /** Имя сервера у программы: инструмент ядру известен как mcp__<server>__<имя>. */
  server: string;
  tools: CoreTool[];
  decide(name: string, input: Record<string, unknown>, signal: AbortSignal): Promise<PipeDecision>;
  /** Вызов начался: адаптер держит ход (новое сообщение программе не уходит), отмена хода обрывает вызов. Вернёт «вызов кончился». */
  hold?(abort: AbortController): () => void;
  /**
   * Перехват программы до инструмента (хук preToolUse у Codex: мост в режиме gate): вход хука как есть, ответ — отказ
   * с причиной или пусто («пусть идёт»). Нет поля — у ключа перехвата нет, операция gate получает отказ.
   */
  gate?(event: Record<string, unknown>, signal: AbortSignal): Promise<{ deny?: string }>;
}

/** Выданный ключ: окружение моста и отзыв. */
export interface PipeKey {
  env: Record<string, string>;
  revoke(): void;
}

interface Reg extends PipeOpen {
  calls: Set<AbortController>;
}

type Ask = { id?: unknown; token?: unknown; op?: unknown; name?: unknown; args?: unknown; event?: unknown };

const pipePath = (tag: string) => (process.platform === "win32" ? `\\\\.\\pipe\\jarvis-tools-${tag}` : path.join(os.tmpdir(), `jarvis-tools-${tag}.sock`));

/** Объявление инструмента для моста: имя, описание и схема входа в JSON Schema. */
function listed(t: CoreTool) {
  let inputSchema: unknown = { type: "object" };
  try {
    inputSchema = z.toJSONSchema(t.schema);
  } catch {
    // схему не перевести: инструмент объявлен без неё, вход всё равно проверит схема при вызове
  }
  return { name: t.name, description: t.description, inputSchema };
}

const refusal = (text: string): CoreResult => ({ ok: false, content: [{ type: "text", text }] });

export class ToolPipe {
  /** Путь канала: один на процесс ядра, случайная часть — чтобы чужой процесс не занял имя заранее. */
  readonly path: string;
  private server: net.Server | null = null;
  private listening: Promise<void> | null = null;
  private readonly keys = new Map<string, Reg>();

  constructor(tag = `${process.pid}-${randomBytes(6).toString("hex")}`) {
    this.path = pipePath(tag);
  }

  /** Сколько ключей живо: для проверок и учёта. */
  get size(): number {
    return this.keys.size;
  }

  private listen(): Promise<void> {
    this.listening ??= new Promise<void>((resolve, reject) => {
      const server = net.createServer((sock) => this.serve(sock));
      server.once("error", (e) => {
        this.listening = null;
        this.server = null;
        reject(new Error(`Канал инструментов ядра не открылся: ${e.message}`));
      });
      server.listen(this.path, () => {
        server.unref();
        resolve();
      });
      this.server = server;
    });
    return this.listening;
  }

  /** Выдать ключ запуску: канал открывается при первом ключе. */
  async open(o: PipeOpen): Promise<PipeKey> {
    await this.listen();
    const token = randomBytes(32).toString("base64url");
    this.keys.set(token, { ...o, calls: new Set() });
    return { env: { [PIPE_VAR]: this.path, [TOKEN_VAR]: token }, revoke: () => this.revoke(token) };
  }

  /** Отозвать ключ: идущие вызовы обрываются, следующие получают отказ. */
  revoke(token: string) {
    const reg = this.keys.get(token);
    if (!reg) return;
    this.keys.delete(token);
    for (const a of reg.calls) a.abort();
  }

  close() {
    for (const t of [...this.keys.keys()]) this.revoke(t);
    this.server?.close();
    this.server = null;
    this.listening = null;
  }

  private serve(sock: net.Socket) {
    sock.setEncoding("utf8");
    const mine = new Set<AbortController>();
    let buf = "";
    const send = (o: Record<string, unknown>) => {
      if (!sock.destroyed) sock.write(`${JSON.stringify(o)}\n`);
    };
    sock.on("data", (s: string) => {
      buf += s;
      if (buf.length > LINE_MAX && !buf.includes("\n")) return void sock.destroy();
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (!line) continue;
        let m: Ask;
        try {
          m = JSON.parse(line) as Ask;
        } catch {
          continue;
        }
        void this.answer(m, mine).then((r) => send({ id: m.id ?? null, ...r }));
      }
    });
    // Мост закрыл канал (программа вышла): его вызовы больше некому отдавать
    sock.on("close", () => {
      for (const a of mine) a.abort();
    });
    sock.on("error", () => undefined);
  }

  private async answer(m: Ask, mine: Set<AbortController>): Promise<Record<string, unknown>> {
    const reg = typeof m.token === "string" ? this.keys.get(m.token) : undefined;
    if (!reg) return { error: "Ключ запуска не действует: запуск закончен или ключ чужой. Инструменты ядра Jarvis недоступны." };
    if (m.op === "list") return { server: reg.server, tools: reg.tools.map(listed) };
    if (m.op === "gate") return this.gate(reg, m.event, mine);
    if (m.op !== "call") return { error: "Неизвестная операция канала." };
    const r = await this.call(reg, String(m.name ?? ""), m.args, mine);
    return { result: { content: r.content, ...(r.ok ? {} : { isError: true }) } };
  }

  /** Перехват до инструмента: решение адаптера. Сбой или обрыв — отказ: перехват, который не ответил, вызов не пропускает. */
  private async gate(reg: Reg, raw: unknown, mine: Set<AbortController>): Promise<Record<string, unknown>> {
    const event = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;
    if (!reg.gate || !event) return { deny: "Перехват ядра Jarvis этому запуску не выдан: вызов не выполнен." };
    const abort = new AbortController();
    reg.calls.add(abort);
    mine.add(abort);
    const release = reg.hold?.(abort);
    try {
      const said = await reg.gate(event, abort.signal);
      if (abort.signal.aborted) return { deny: "Вызов отменён: ход оборван или запуск остановлен." };
      return said.deny ? { deny: said.deny.slice(0, 4000) } : {};
    } catch (e) {
      return { deny: `Перехват ядра Jarvis упал: ${(e as Error).message}`.slice(0, 500) };
    } finally {
      reg.calls.delete(abort);
      mine.delete(abort);
      release?.();
    }
  }

  private async call(reg: Reg, name: string, raw: unknown, mine: Set<AbortController>): Promise<CoreResult> {
    const tool = reg.tools.find((t) => t.name === name);
    if (!tool) return refusal(`Инструмента ${name.slice(0, 80)} у этого запуска нет.`);
    const bad = (e: z.ZodError) => refusal(`Вход инструмента ${tool.name} не прошёл проверку: ${e.issues.slice(0, 3).map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
    const args = tool.schema.safeParse(raw ?? {});
    if (!args.success) return bad(args.error);
    const abort = new AbortController();
    reg.calls.add(abort);
    mine.add(abort);
    const release = reg.hold?.(abort);
    try {
      const said = await reg.decide(`mcp__${reg.server}__${tool.name}`, args.data, abort.signal);
      if (abort.signal.aborted) return refusal("Вызов отменён: ход оборван или запуск остановлен.");
      if (said.behavior !== "allow") return refusal(said.message || "Действие отклонено ядром Jarvis.");
      // Политика могла поправить вход: он проходит схему заново
      const input = said.updatedInput && Object.keys(said.updatedInput).length ? tool.schema.safeParse(said.updatedInput) : args;
      if (!input.success) return bad(input.error);
      return await tool.run(input.data, { signal: abort.signal, callId: randomUUID() });
    } catch (e) {
      // Сбой обработчика — отказ со словами, а не молчание: модель не ждёт ответа, которого не будет
      return refusal(`Инструмент ${tool.name} упал: ${(e as Error).message}`.slice(0, 500));
    } finally {
      reg.calls.delete(abort);
      mine.delete(abort);
      release?.();
    }
  }
}

/** Канал процесса ядра: один на всех, открывается при первом ключе. */
export const toolPipe = new ToolPipe();
