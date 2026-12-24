// Мост инструментов ядра Jarvis: MCP-сервер по stdio, которого поднимает программа другого движка (Antigravity, Codex).
// Сам он ничего не решает и не исполняет: объявления инструментов и каждый вызов он берёт у ядра по именованному каналу
// (core/tools/pipe.ts) с ключом запуска и возвращает программе настоящий результат обработчика. Канал и ключ — в
// окружении: ENGINE_TOOLS_PIPE и ENGINE_TOOLS_TOKEN. Других адресов ядра мост не знает, сетью не ходит.
// Запуск: node bridge.mjs. Зависимостей нет: программа запускает его своим node.
// Режим gate (node bridge.mjs gate) — хук preToolUse исполнителя Codex: вход хука со stdin уходит ядру операцией gate,
// отказ ядра печатается ответом хука (permissionDecision deny). Любой сбой — тоже отказ: вызов без решения ядра не идёт.
import net from "node:net";

const PIPE = process.env.ENGINE_TOOLS_PIPE ?? "";
const TOKEN = process.env.ENGINE_TOOLS_TOKEN ?? "";

const out = (o) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...o })}\n`);

/** Связь с ядром: одна на процесс, после обрыва поднимается заново на следующий запрос. */
let sock = null;
let seq = 0;
const waits = new Map();

function link() {
  if (sock && !sock.destroyed) return sock;
  const s = net.connect(PIPE);
  s.setEncoding("utf8");
  let buf = "";
  s.on("data", (chunk) => {
    buf += chunk;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      const w = waits.get(m.id);
      if (w) {
        waits.delete(m.id);
        w.resolve(m);
      }
    }
  });
  const drop = (e) => {
    if (sock === s) sock = null;
    for (const w of waits.values()) w.reject(e ?? new Error("канал закрыт"));
    waits.clear();
  };
  s.on("error", drop);
  s.on("close", () => drop());
  sock = s;
  return s;
}

/** Запрос к ядру: ответ или ошибка канала словами. */
function ask(op, extra = {}) {
  if (!PIPE || !TOKEN) return Promise.reject(new Error("мосту не передали канал и ключ ядра"));
  return new Promise((resolve, reject) => {
    const id = ++seq;
    waits.set(id, { resolve, reject });
    link().write(`${JSON.stringify({ id, token: TOKEN, op, ...extra })}\n`);
  });
}

const text = (t) => ({ content: [{ type: "text", text: t }], isError: true });

async function handle(m) {
  if (m.id === undefined || m.id === null) return;
  if (m.method === "initialize")
    return out({ id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "jarvis-bridge", version: "1" } } });
  if (m.method === "ping") return out({ id: m.id, result: {} });
  if (m.method === "tools/list") {
    try {
      const r = await ask("list");
      if (r.error) return out({ id: m.id, error: { code: -32000, message: String(r.error) } });
      // alwaysLoad — для Antigravity CLI: без пометки инструменты сервера грузятся по нужде, и модель их сразу не видит
      const tools = (Array.isArray(r.tools) ? r.tools : []).map((t) => ({ ...t, _meta: { ...t._meta, "antigravity/alwaysLoad": true } }));
      return out({ id: m.id, result: { tools } });
    } catch (e) {
      return out({ id: m.id, error: { code: -32000, message: `Ядро Jarvis недоступно: ${e.message}` } });
    }
  }
  if (m.method === "tools/call") {
    try {
      const r = await ask("call", { name: String(m.params?.name ?? ""), args: m.params?.arguments ?? {} });
      return out({ id: m.id, result: r.error ? text(String(r.error)) : r.result });
    } catch (e) {
      return out({ id: m.id, result: text(`Ядро Jarvis недоступно: ${e.message}. Вызов не выполнен.`) });
    }
  }
  out({ id: m.id, error: { code: -32601, message: "method not found" } });
}

/** Ответ хука: отказ с причиной. Пустой вывод и код 0 — «пусть идёт». */
const denyHook = (reason) =>
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: String(reason || "Отклонено ядром Jarvis.").slice(0, 4000) } }), () => process.exit(0));

async function gate(raw) {
  let event;
  try {
    event = JSON.parse(raw);
  } catch {
    return denyHook("Перехват ядра Jarvis не разобрал вызов: он не выполнен.");
  }
  try {
    const r = await ask("gate", { event });
    if (r.error || r.deny) return denyHook(r.error ?? r.deny);
    sock?.destroy();
    process.exit(0);
  } catch (e) {
    denyHook(`Ядро Jarvis недоступно: ${e.message}. Вызов не выполнен.`);
  }
}

/** Запросы, ответ на которые ещё не ушёл программе. */
let busy = 0;
let ending = false;
const quit = () => {
  sock?.destroy();
  // выход после того, как ответы дописаны в канал программы
  process.stdout.write("", () => process.exit(0));
};

let buf = "";
process.stdin.setEncoding("utf8");
if (process.argv[2] === "gate") {
  // Хук: весь вход — один JSON до конца stdin
  process.stdin.on("data", (s) => (buf += s));
  process.stdin.on("end", () => void gate(buf));
} else {
  process.stdin.on("data", (s) => {
    buf += s;
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let m;
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      busy++;
      void handle(m).finally(() => {
        busy--;
        if (ending && !busy) quit();
      });
    }
  });
  // Программа закрыла stdin — сервер ей больше не нужен: начатые ответы дописываются, потом выход
  process.stdin.on("end", () => {
    ending = true;
    if (!busy) quit();
  });
}
