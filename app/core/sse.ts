// Поток событий в браузер. У каждого события номер; клиент после обрыва присылает Last-Event-ID
// и получает пропущенное из буфера. Если часть пропущенного из буфера уже ушла или номер выдан прошлой жизнью
// ядра — событие reset, клиент перечитывает снимок целиком.
import type { IncomingMessage, ServerResponse } from "node:http";
import { maskDeep } from "./redact.ts";

export type EventType = "live" | "session" | "limits" | "projects" | "index" | "reset" | "runs" | "run-item" | "navigate" | "tasks" | "settings" | "notice" | "system" | "keys" | "leads" | "machine" | "alarms" | "roles" | "updates";

interface Ev {
  id: number;
  type: EventType;
  data: string;
}

const BUFFER = 400;
/**
 * События, которые несут состояние целиком: панель заменяет им прежнее, поэтому в буфере хватает последнего каждого вида.
 * Иначе частые снимки по сотне килобайт занимали бы весь буфер и вытесняли из него сессии и шаги запусков.
 */
const WHOLE: ReadonlySet<EventType> = new Set<EventType>(["live", "limits", "projects", "index", "runs", "tasks", "settings", "system", "leads", "machine", "alarms", "roles", "updates"]);

export class Hub {
  private seq = 0;
  private ring: Ev[] = [];
  /** Номер последнего события, вытесненного переполнением: клиент, отставший до него, буфером уже не догонит. */
  private lost = 0;
  private clients = new Set<ServerResponse>();

  constructor() {
    // Именованное событие, а не комментарий: клиент видит его и по тишине понимает, что связь
    // потеряна (прокси, например dev-сервер Vite, может держать мёртвое соединение открытым).
    setInterval(() => {
      for (const c of this.clients) c.write("event: ping\ndata: {}\n\n");
    }, 10e3).unref();
  }

  get size() {
    return this.clients.size;
  }

  /**
   * transient — без номера и мимо кольцевого буфера: частые события (поток текста запуска) иначе
   * вытеснили бы остальное. Их пропуск клиент догоняет запросом GET /api/runs/:id по счётчику rev.
   */
  send(type: EventType, payload: unknown, transient = false) {
    if (transient) {
      const frame = `event: ${type}\ndata: ${JSON.stringify(maskDeep(payload))}\n\n`;
      for (const c of this.clients) c.write(frame);
      return;
    }
    const ev: Ev = { id: ++this.seq, type, data: JSON.stringify(maskDeep(payload)) };
    if (WHOLE.has(type)) {
      const i = this.ring.findIndex((e) => e.type === type);
      if (i !== -1) this.ring.splice(i, 1);
    }
    this.ring.push(ev);
    if (this.ring.length > BUFFER) this.lost = this.ring.shift()!.id;
    const frame = this.frame(ev);
    for (const c of this.clients) c.write(frame);
  }

  private frame(ev: Ev) {
    return `id: ${ev.id}\nevent: ${ev.type}\ndata: ${ev.data}\n\n`;
  }

  attach(req: IncomingMessage, res: ServerResponse, since?: string | null) {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
    });
    res.write("retry: 1500\n\n");
    // Браузер сам присылает Last-Event-ID при своём переподключении; при новом EventSource
    // клиент передаёт номер в ?since=.
    const last = Number(req.headers["last-event-id"] ?? since ?? NaN);
    if (Number.isFinite(last)) {
      if (last < this.lost || last > this.seq) res.write(this.frame({ id: this.seq, type: "reset", data: "{}" }));
      else for (const ev of this.ring) if (ev.id > last) res.write(this.frame(ev));
    }
    this.clients.add(res);
    req.on("close", () => this.clients.delete(res));
  }
}
