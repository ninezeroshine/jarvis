// Служебный вызов модели Gemini (Engine.ask): одна сессия протокола на один вопрос. Правила сессии те же, что у запуска
// (session.ts), только решать вызовы некому (canUseTool нет): любой запрос разрешения программа получает отказом. Есть
// инструменты, которые она выполняет без запроса (поиск в сети, шаги плана), поэтому первый же вызов инструмента обрывает
// весь служебный вызов, а не одно действие.
import type { Options, SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { jsonObject, jsonRequest } from "../answer.ts";
import { SignInError, signInText } from "../signin.ts";
import type { EngineAsk, EngineSession } from "../types.ts";

export async function askAntigravity(o: EngineAsk, open: (p: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => EngineSession): Promise<unknown> {
  o.signal.throwIfAborted();
  async function* once(): AsyncGenerator<SDKUserMessage> {
    yield { type: "user", message: { role: "user", content: `${o.prompt}\n\n${jsonRequest(o.schema)}` }, parent_tool_use_id: null } as SDKUserMessage;
  }
  const session = open({
    prompt: once(),
    options: { cwd: o.cwd, model: o.model, maxTurns: 1, permissionMode: "default", systemPrompt: { type: "preset", preset: "claude_code", append: o.system }, ...(o.effort ? { effort: o.effort as Options["effort"] } : {}) },
  });
  const stop = () => session.close();
  o.signal.addEventListener("abort", stop, { once: true });
  let text = "";
  let auth = false;
  try {
    for await (const m of session) {
      const e = m as Record<string, any>;
      if (e.type === "failure" && e.kind === "auth") auth = true;
      if (e.type === "system" && e.subtype === "init" && e.apiKeySource !== "none") throw new Error(`${e.apiKeySource}: служебный вызов остановлен`);
      if (e.type === "assistant") {
        const blocks: { type?: string; name?: string; text?: string }[] = e.message?.content ?? [];
        const tool = blocks.find((b) => b.type === "tool_use");
        if (tool) throw new Error(`модель попыталась вызвать инструмент ${String(tool.name).slice(0, 60)}: служебный вызов идёт без инструментов`);
        const said = blocks.map((b) => b.text ?? "").join("");
        // Просьба войти уже стоит в тексте сбоя впереди слов программы (session.ts), а SignInError ставит её сам
        if (e.isApiErrorMessage) throw auth ? new SignInError("Gemini", said.replace(`API Error: ${signInText("Gemini")}. `, "").slice(0, 300)) : new Error(`Antigravity CLI: ${said.slice(0, 300)}`);
        text += said;
      }
      if (e.type === "result") {
        if (e.is_error) throw new Error(`ход не удался (${e.subtype})`);
        return jsonObject(text);
      }
    }
    throw new Error("ответ оборвался");
  } catch (e) {
    // Отмена снимает процесс, и поток кончается «сам»: наружу — причина отмены, одна у всех программ
    o.signal.throwIfAborted();
    throw e;
  } finally {
    o.signal.removeEventListener("abort", stop);
    session.close();
  }
}
