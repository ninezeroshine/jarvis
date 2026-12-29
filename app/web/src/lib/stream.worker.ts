// SharedWorker панели: одно соединение с ядром на все вкладки этой сборки (stream.ts). Состояния не хранит — вкладка
// подключается сюда раньше, чем просит снимок, и всё, что случилось позже снимка, получает событиями.
import { kernelStream, type StreamMsg } from "./stream.ts";

const ports = new Set<MessagePort>();
let stream: ReturnType<typeof kernelStream> | null = null;
let conn: StreamMsg | null = null;

function toAll(m: StreamMsg) {
  if (m.k !== "ev") conn = m;
  for (const p of ports) p.postMessage(m);
}

function leave(port: MessagePort) {
  ports.delete(port);
  if (ports.size) return;
  // Последняя вкладка ушла: ядру незачем слать события в пустоту
  stream?.close();
  stream = null;
  conn = null;
}

addEventListener("connect", (e) => {
  const port = (e as MessageEvent).ports[0]!;
  ports.add(port);
  port.onmessage = (m: MessageEvent<"hi" | "bye" | "wake">) => {
    if (m.data === "bye") return leave(port);
    if (m.data === "wake") return stream?.wake();
    port.postMessage({ k: "alive" } satisfies StreamMsg);
  };
  stream ??= kernelStream(toAll);
  if (conn) port.postMessage(conn);
});
