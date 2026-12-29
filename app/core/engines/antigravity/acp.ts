// Клиент Agent Client Protocol поверх дочернего процесса: JSON-RPC 2.0, одно сообщение — одна строка JSON
// в stdin и stdout. Про смысл сообщений этот файл не знает: запросы и уведомления программы он отдаёт владельцу.
// Строки stdout, которые не разбираются как JSON, пропускаются; сообщения самой программы идут в stderr.
import type { ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface AcpHandlers {
  /** Запрос программы к клиенту. Что вернул обработчик, уходит ответом; бросил — уходит ошибка протокола. */
  request(method: string, params: Record<string, unknown>, id: unknown): Promise<unknown>;
  notify(method: string, params: Record<string, unknown>): void;
  /** Ответ на запрос программы записан ей в stdin: что отправят отсюда, она прочитает уже после ответа. */
  answered?(): void;
  /** Процесс завершился или не создался. stderr — хвост его потока ошибок. */
  exit(code: number | null, stderr: string): void;
}

export interface AcpError extends Error {
  rpc?: { code?: number; message?: string };
}

export class Acp {
  private next = 1;
  private waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout | null }>();
  private err = "";
  private gone = false;
  private open = 0;
  private readonly child: ChildProcess;

  constructor(child: ChildProcess, on: AcpHandlers) {
    this.child = child;
    const text = new StringDecoder("utf8");
    let buf = "";
    child.stdout?.on("data", (b: Buffer) => {
      buf += text.write(b);
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) this.incoming(line, on);
      }
    });
    const errText = new StringDecoder("utf8");
    child.stderr?.on("data", (b: Buffer) => {
      this.err = (this.err + errText.write(b)).slice(-4000);
    });
    // Программа могла завершиться, не дочитав вход: ошибка записи в закрытый stdin не должна ронять ядро
    child.stdin?.on("error", () => undefined);
    const end = (code: number | null) => {
      if (this.gone) return;
      this.gone = true;
      for (const w of this.waiting.values()) {
        if (w.timer) clearTimeout(w.timer);
        w.reject(new Error("процесс программы завершился"));
      }
      this.waiting.clear();
      on.exit(code, this.err);
    };
    child.on("error", () => end(null));
    child.on("close", (code) => end(code));
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  /** Программа ждёт ответа: её запрос прочитан, а ответ ей ещё не записан. */
  get awaited(): boolean {
    return this.open > 0;
  }

  /** Конец ввода: программа завершается сама, даже если снятие дерева процессов её не достало. */
  end() {
    this.child.stdin?.end();
  }

  private write(o: unknown) {
    if (this.gone) return;
    this.child.stdin?.write(`${JSON.stringify(o)}\n`, "utf8");
  }

  private incoming(line: string, on: AcpHandlers) {
    let m: { id?: unknown; method?: unknown; params?: unknown; result?: unknown; error?: { code?: number; message?: string } };
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (!m || typeof m !== "object") return;
    const params = (m.params && typeof m.params === "object" ? m.params : {}) as Record<string, unknown>;
    if (typeof m.method === "string" && m.id !== undefined) {
      const id = m.id;
      const answer = (body: object) => {
        this.write({ jsonrpc: "2.0", id, ...body });
        this.open--;
        on.answered?.();
      };
      this.open++;
      on.request(m.method, params, id).then(
        (result) => answer({ result }),
        () => answer({ error: { code: -32603, message: "client handler failed" } }),
      );
    } else if (typeof m.method === "string") on.notify(m.method, params);
    else if (typeof m.id === "number") {
      const w = this.waiting.get(m.id);
      if (!w) return;
      this.waiting.delete(m.id);
      if (w.timer) clearTimeout(w.timer);
      if (m.error) w.reject(Object.assign(new Error(String(m.error.message ?? "ошибка протокола")), { rpc: m.error }) as AcpError);
      else w.resolve(m.result);
    }
  }

  /** timeoutMs = 0 — ждать без срока (ход модели). */
  request<T = Record<string, unknown>>(method: string, params: unknown, timeoutMs = 60e3): Promise<T> {
    if (this.gone) return Promise.reject(new Error("процесс программы завершился"));
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.waiting.delete(id);
            reject(new Error(`программа не ответила на ${method} за ${Math.round(timeoutMs / 1000)} с`));
          }, timeoutMs)
        : null;
      timer?.unref();
      this.waiting.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      this.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  /** params undefined — уведомление без поля params (initialized у Codex объявлено так). */
  notify(method: string, params?: unknown) {
    this.write(params === undefined ? { jsonrpc: "2.0", method } : { jsonrpc: "2.0", method, params });
  }
}
