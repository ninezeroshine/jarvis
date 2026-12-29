// Поток событий ядра. Соединение одно на все вкладки: его держит SharedWorker (stream.worker.ts) и раздаёт вкладкам.
// Браузер открывает к одному адресу не больше шести соединений, и семь вкладок со своим потоком каждая оставляли панель
// без ответов. Воркер живёт отдельно от вкладок: закрытая, уснувшая или зависшая вкладка другим не мешает. Нет
// SharedWorker или он молчит — вкладка открывает свой поток.

/** Событие ядра строкой: разбирает его вкладка, и только то, что ей нужно. id пуст у событий без номера. */
export interface Frame {
  k: "ev";
  type: string;
  id: string;
  data: string;
}
/** Что приходит вкладке: событие, смена связи с ядром или «я живой» от воркера. */
export type StreamMsg = Frame | { k: "open" } | { k: "down" } | { k: "alive" };

const TYPES = [
  "live", "session", "limits", "projects", "index", "reset", "runs", "run-item", "navigate", "tasks", "settings", "notice",
  "system", "keys", "leads", "machine", "alarms", "roles", "models", "updates", "actions", "remote", "news",
];
/** Ядро шлёт ping раз в 10 с; тишина дольше — связь потеряна. */
const SILENCE = 25e3;
const WATCH_MS = 5e3;
/** Вкладка вернулась или появилась сеть, а ping не приходил дольше этого — соединение мертво, ждать SILENCE незачем. */
const STALE = 12e3;

/** Соединение с ядром: само переподключается и просит пропущенное с последнего номера. wake — проверить его прямо сейчас. */
export function kernelStream(sink: (m: StreamMsg) => void, since = ""): { close: () => void; wake: () => void } {
  let es: EventSource | null = null;
  let last = since;
  let seen = Date.now();
  let retry: ReturnType<typeof setTimeout> | null = null;

  const connect = () => {
    es?.close();
    seen = Date.now();
    const mine = (es = new EventSource(`/api/events${last ? `?since=${last}` : ""}`));
    mine.onopen = () => {
      seen = Date.now();
      sink({ k: "open" });
    };
    mine.onerror = () => {
      sink({ k: "down" });
      // Ответ не 200 (ядро лежит за прокси) закрывает EventSource навсегда — переподключаемся сами
      if (mine.readyState === EventSource.CLOSED && mine === es)
        retry ??= setTimeout(() => {
          retry = null;
          connect();
        }, 2000);
    };
    mine.addEventListener("ping", () => {
      seen = Date.now();
      sink({ k: "open" });
    });
    for (const type of TYPES)
      mine.addEventListener(type, (e) => {
        const m = e as MessageEvent<string>;
        seen = Date.now();
        // lastEventId у события без номера — номер предыдущего: сам он нового не несёт
        const id = m.lastEventId !== last ? m.lastEventId : "";
        if (id) last = id;
        sink({ k: "ev", type, id, data: m.data });
      });
  };
  connect();
  // Прокси (dev-сервер) может держать мёртвое соединение открытым, и onerror не придёт
  const watch = setInterval(() => {
    if (Date.now() - seen <= SILENCE) return;
    sink({ k: "down" });
    connect();
  }, WATCH_MS);

  return {
    wake() {
      if (es?.readyState === EventSource.OPEN && Date.now() - seen <= STALE) return;
      if (retry) clearTimeout(retry);
      retry = null;
      connect();
    },
    close() {
      clearInterval(watch);
      if (retry) clearTimeout(retry);
      es?.close();
      es = null;
    },
  };
}

/** Порт SharedWorker: типов воркера в проекте нет, здесь — только то, что нужно вкладке. */
type Port = Pick<MessagePort, "postMessage" | "close" | "start"> & { onmessage: ((e: MessageEvent<StreamMsg>) => void) | null };

/**
 * Поток для вкладки. sink получает события; lost зовётся, когда вкладка сменила источник и могла что-то пропустить:
 * состояние и открытые ленты надо перечитать. close — насовсем; pause и resume — вход издалека заперли и отперли.
 */
export function tabStream(sink: (m: StreamMsg) => void, lost: () => void): { close: () => void; pause: () => void; resume: () => void } {
  let close: (() => void) | null = null;
  let over = false;
  let paused = false;
  let last = "";
  let seen = Date.now();
  let asked = false;
  /** Сколько раз подряд воркер промолчал: после второго вкладка держит свой поток. */
  let silent = 0;
  let ask: (() => void) | null = null;
  let wake = () => {};

  const got = (m: StreamMsg) => {
    seen = Date.now();
    asked = false;
    if (m.k === "alive") return;
    if (m.k === "ev" && m.id) last = m.id;
    sink(m);
  };

  const direct = () => {
    ask = null;
    const s = kernelStream(got, last);
    close = () => s.close();
    wake = s.wake;
  };
  const shared = () => {
    let port: Port;
    try {
      const w = new SharedWorker(new URL("./stream.worker.ts", import.meta.url), { type: "module" });
      // Скрипт воркера не загрузился (старая сборка): ждать его нечего
      w.onerror = () => {
        if (ask !== hello) return;
        silent = 2;
        open();
        lost();
      };
      port = w.port as Port;
    } catch {
      return direct();
    }
    const hello = () => port.postMessage("hi");
    port.onmessage = (e) => got(e.data);
    port.start();
    ask = hello;
    wake = () => port.postMessage("wake");
    close = () => {
      port.onmessage = null;
      port.postMessage("bye");
      port.close();
    };
    hello();
    asked = true;
  };
  const open = () => {
    if (over || paused) return;
    close?.();
    seen = Date.now();
    asked = false;
    if (typeof SharedWorker === "undefined" || silent >= 2) direct();
    else shared();
  };
  open();

  // Молчит воркер, а не ядро: про лежащее ядро он говорит сам. Сначала спрашиваем — у проснувшейся вкладки события ещё в очереди
  setInterval(() => {
    if (!ask || !close || document.visibilityState === "hidden") return;
    if (asked && Date.now() - seen > WATCH_MS * 2 - 500) {
      silent++;
      open();
      lost();
    } else if (!asked && Date.now() - seen > SILENCE) {
      asked = true;
      seen = Date.now();
      ask();
    }
  }, WATCH_MS);

  // Появилась сеть или вернулись на вкладку (телефон достали из кармана): мёртвое соединение — заменить сразу
  addEventListener("online", () => close && wake());
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && close && wake());

  // Ушедшая страница соединения не держит. Вернули её из кэша «назад» — подключаемся заново
  const hang = () => {
    close?.();
    close = null;
  };
  addEventListener("pagehide", hang);
  addEventListener("pageshow", (e) => {
    if (!e.persisted || close || over || paused) return;
    open();
    lost();
  });
  return {
    close() {
      over = true;
      hang();
    },
    pause() {
      paused = true;
      hang();
    },
    resume() {
      if (!paused) return;
      paused = false;
      open();
      lost();
    },
  };
}
