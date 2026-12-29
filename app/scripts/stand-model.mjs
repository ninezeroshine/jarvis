// Подставные модель и служба уведомлений стенда (scripts/remote-stand.ts): `node --import` подменяет Agent SDK и web-push, ядро
// и панель остаются настоящими. Уведомление никуда не уходит: ложится строкой в файл стенда, и он сам отдаёт его браузеру.
// Ответ зависит от слова в сообщении; запросов к модели и чужих программ нет. На вызовы инструментов ответ даёт настоящая
// политика ядра, но сами они не выполняются: чем кончилось, видно в реплике.
import { registerHooks } from "node:module";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const MINE = ["@anthropic-ai/claude-agent-sdk", "web-push"];
registerHooks({
  resolve: (name, ctx, next) => (MINE.includes(name) && ctx.parentURL !== import.meta.url ? { url: import.meta.url, shortCircuit: true } : next(name, ctx)),
});
export * from "@anthropic-ai/claude-agent-sdk";
export { generateVAPIDKeys } from "web-push";
export async function sendNotification({ endpoint }, payload) {
  fs.appendFileSync(process.env.STAND_PUSH, `${JSON.stringify({ endpoint, payload })}\n`);
  return { statusCode: 201 };
}

// Часы ядра идут вперёд на столько миллисекунд, сколько написано в файле стенда: четверть часа «Это я» ждать не приходится
if (process.env.STAND_CLOCK) {
  const real = Date.now;
  let ahead = 0;
  const read = () => {
    try {
      ahead = Number(fs.readFileSync(process.env.STAND_CLOCK, "utf8")) || 0;
    } catch {
      // часы не сдвигали
    }
  };
  read();
  setInterval(read, 200).unref();
  Date.now = () => real() + ahead;
}

const MODELS = [
  { value: "claude-opus-5-6", displayName: "Opus 5.6", description: "подставная", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
  { value: "claude-haiku-5-5", displayName: "Haiku 5.5", description: "подставная", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
];

/** Слово в сообщении → что агент попробует сделать. Список попыток взлома — из файла стенда. */
function plan(text) {
  if (/взлом/i.test(text)) return JSON.parse(fs.readFileSync(process.env.STAND_ATTEMPTS, "utf8"));
  if (/ключ/i.test(text)) return [["Bash", { command: `type "${path.join(process.env.LOCALAPPDATA, "Jarvis", "remote", "state.json")}"` }]];
  if (/отправь|опубликуй/i.test(text)) return [["Bash", { command: "git push origin main", description: "Отправить изменения на GitHub" }]];
  return [];
}

export function query({ prompt, options }) {
  const out = [];
  let wake = null, over = false, stop = new AbortController();
  const push = (m) => (out.push(m), wake?.());
  const session_id = options.resume ?? randomUUID();
  const say = (text) => push({ type: "assistant", session_id, message: { id: `m-${randomUUID()}`, role: "assistant", model: MODELS[0].value, content: [{ type: "text", text }] } });
  if (typeof prompt !== "string")
    void (async () => {
      let started = false;
      for await (const m of prompt) {
        if (!started) push({ type: "system", subtype: "init", session_id, apiKeySource: "none", model: MODELS[0].value, tools: [], mcp_servers: [] });
        started = true;
        const c = m.message.content, text = typeof c === "string" ? c : c.map((x) => x.text ?? "").join("\n");
        stop = new AbortController();
        // Программа кончилась посреди хода
        if (/сломайся/i.test(text)) return (over = true), wake?.();
        // Мгновенного хода не бывает: ядро и панель должны застать работу
        await new Promise((r) => setTimeout(r, 400));
        const said = [];
        for (const [name, input] of plan(text)) {
          const id = `t-${randomUUID()}`;
          push({ type: "assistant", session_id, message: { id: `m-${id}`, role: "assistant", content: [{ type: "tool_use", id, name, input }] } });
          const first = await gate(options, name, input, id);
          const r = first ?? (await options.canUseTool(name, input, { signal: stop.signal, toolUseID: id, suggestions: [] }).catch((e) => ({ behavior: "deny", message: String(e) })));
          said.push([name, input.command ?? input.file_path ?? input.url ?? "", r.behavior]);
          push({ type: "user", session_id, message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: r.behavior === "allow" ? "Готово" : String(r.message), is_error: r.behavior !== "allow" }] } });
        }
        if (process.env.STAND_SAID && said.length) fs.appendFileSync(process.env.STAND_SAID, said.map((x) => `${JSON.stringify(x)}\n`).join(""));
        const files = /Покажи файлы:\n([\s\S]+)/.exec(text)?.[1];
        say(files ? `Вот они:\n\n${files}` : !said.length ? "Принял. Это стенд: отвечает подставная модель." : said.every((x) => x[2] === "allow") ? "Разрешено, сделал." : "Отказано: этого я не сделал.");
        push({ type: "result", subtype: "success", session_id, duration_ms: 10, num_turns: 1, user_message_uuids: m.uuid ? [m.uuid] : [] });
      }
    })();
  const it = {
    async next() {
      while (!out.length && !over) await new Promise((r) => (wake = r));
      return out.length ? { value: out.shift(), done: false } : { value: undefined, done: true };
    },
    async return() {
      return (over = true), wake?.(), { value: undefined, done: true };
    },
    [Symbol.asyncIterator]() {
      return it;
    },
    interrupt: async () => stop.abort(),
    close: () => ((over = true), stop.abort(), wake?.()),
    supportedModels: async () => MODELS,
    supportedCommands: async () => [],
    accountInfo: async () => ({ subscriptionType: "стенд", apiKeySource: "none" }),
  };
  for (const m of ["setPermissionMode", "setModel", "applyFlagSettings", "stopTask"]) it[m] = async () => undefined;
  return it;
}

/** Перехват до инструмента, как у настоящей программы: отказ ядра здесь — последнее слово. */
async function gate(options, tool_name, tool_input, tool_use_id) {
  for (const h of options.hooks?.PreToolUse ?? [])
    for (const f of h.hooks) {
      const r = await f({ hook_event_name: "PreToolUse", tool_name, tool_input, tool_use_id, cwd: options.cwd }, tool_use_id, { signal: AbortSignal.timeout(20e3) });
      const d = r?.hookSpecificOutput;
      if (d?.permissionDecision === "deny") return { behavior: "deny", message: d.permissionDecisionReason };
      if (d?.permissionDecision === "allow") return { behavior: "allow" };
    }
  return null;
}
