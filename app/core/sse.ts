// Поток событий в браузер. У каждого события номер; клиент после обрыва присылает Last-Event-ID
// и получает пропущенное из буфера. Если часть пропущенного из буфера уже ушла или номер выдан прошлой жизнью
// ядра — событие reset, клиент перечитывает снимок целиком.
import type { IncomingMessage, ServerResponse } from "node:http";
import { maskDeep } from "./redact.ts";

/**
 * remote — сигнал без данных: состояние доступа издалека у каждого своё, панель перечитывает его сама. news — новость для
 * уведомления (core/news.ts): страница дома показывает то же, что ядро отправило на телефоны.
 */
export type EventType = "remote" | "news" | "live" | "session" | "limits" | "projects" | "index" | "reset" | "runs" | "run-item" | "navigate" | "tasks" | "settings" | "notice" | "system" | "keys" | "leads" | "machine" | "alarms" | "roles" | "models" | "updates" | "actions";

interface Ev {
  id: number;
  type: EventType;
  data: string;
}

const BUFFER = 400;
/** Клиент не забрал столько — он отстал (спящий телефон, оборванная связь): соединение рвётся, вернётся он со своего номера. */
const BEHIND_MAX = 4 * 1024 * 1024;
/**
 * События, которые несут состояние целиком: панель заменяет им прежнее, поэтому в буфере хватает последнего каждого вида.
 * Иначе частые снимки по сотне килобайт занимали бы весь буфер и вытесняли из него сессии и шаги запусков.
 */
const WHOLE: ReadonlySet<EventType> = new Set<EventType>(["live", "limits", "projects", "index", "runs", "tasks", "settings", "system", "leads", "machine", "alarms", "roles", "updates", "actions"]);

export class Hub {
  /** Счёт начинается от часов: номер прошлой жизни ядра всегда меньше, и отставший на неё клиент получает reset. */
  private seq = Date.now();
  private ring: Ev[] = [];
  /** Номер последнего события, вытесненного переполнением: клиент, отставший до него, буфером уже не догонит. */
  private lost = this.seq;
  private clients = new Set<ServerResponse>();

  constructor() {
    // Именованное событие, а не комментарий: клиент видит его и по тишине понимает, что связь
    // потеряна (прокси, например dev-сервер Vite, может держать мёртвое соединение открытым).
    setInterval(() => {
      this.write("event: ping\ndata: {}\n\n");
    }, 10e3).unref();
  }

  get size() {
    return this.clients.size;
  }

  /** Номер последнего события: снимок несёт его, и панель знает, какие события он уже учёл. */
  get last() {
    return this.seq;
  }

  /**
   * transient — без номера и мимо кольцевого буфера: частые события (поток текста запуска) иначе
   * вытеснили бы остальное. Их пропуск клиент догоняет запросом GET /api/runs/:id по счётчику rev.
   */
  send(type: EventType, payload: unknown, transient = false) {
    if (transient) {
      return this.write(`event: ${type}\ndata: ${JSON.stringify(maskDeep(payload))}\n\n`);
    }
    const ev: Ev = { id: ++this.seq, type, data: JSON.stringify(maskDeep(payload)) };
    if (WHOLE.has(type)) {
      const i = this.ring.findIndex((e) => e.type === type);
      if (i !== -1) this.ring.splice(i, 1);
    }
    this.ring.push(ev);
    if (this.ring.length > BUFFER) this.lost = this.ring.shift()!.id;
    this.write(this.frame(ev));
  }

  private write(frame: string) {
    for (const c of this.clients) {
      if (c.writableLength > BEHIND_MAX) {
        this.clients.delete(c);
        c.destroy();
      } else c.write(frame);
    }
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
