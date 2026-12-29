// Служебный вызов модели ChatGPT (Engine.ask): свой короткий процесс сервера протокола, один разговор без записи на диск
// (ephemeral), один ход. Не служебный процесс карточки: у того есть оболочка, и снять его по отмене значило бы оборвать
// вход владельца. Здесь оболочки, веб-поиска, субагентов, MCP и скиллов нет, песочница только на чтение; любой шаг модели и
// любой встречный запрос программы обрывают весь вызов, а не одно действие.
//
// Поля ephemeral и outputSchema сверены по схеме протокола codex-cli 0.180.0 (app-server generate-ts), живого хода не было.
import { jsonObject } from "../answer.ts";
import { SignInError } from "../signin.ts";
import type { EngineAsk } from "../types.ts";
import { killTree, NO_SHELL, startServer } from "./program.ts";
import { CodexRpc } from "./rpc.ts";
import { NO_SKILLS, type SessionCtx } from "./session.ts";
import { accountOf, failureOf, obj, stepOf } from "./translate.ts";

export async function askCodex(o: EngineAsk, ctx: Pick<SessionCtx, "d" | "home" | "exe" | "signedIn" | "effectiveEffort">): Promise<unknown> {
  o.signal.throwIfAborted();
  const child = startServer(ctx.d, ctx.exe, ctx.home, NO_SHELL);
  const { pid } = child;
  let done!: (text: string) => void;
  let fail!: (e: unknown) => void;
  const answer = new Promise<string>((resolve, reject) => ((done = resolve), (fail = reject)));
  const noTools = (what: string) => fail(new Error(`модель попыталась вызвать инструмент (${what.slice(0, 60)}): служебный вызов идёт без инструментов`));
  let said = "";
  const rpc = new CodexRpc(child, {
    notify: (method, p) => {
      const item = method === "item/started" || method === "item/completed" ? obj(p.item) : null;
      const step = item && stepOf(item);
      if (step) return noTools(step.name);
      if (method === "item/completed" && item?.type === "agentMessage" && typeof item.text === "string") said = item.text;
      if (method !== "turn/completed") return;
      const turn = obj(p.turn);
      if (turn?.status === "completed") return done(said);
      const f = failureOf(turn?.error);
      if (f.kind !== "auth") return fail(new Error(f.text));
      ctx.signedIn(false);
      fail(new SignInError("ChatGPT", f.text));
    },
    request: async (method) => {
      noTools(method);
      throw new Error("не поддерживается");
    },
    exit: (code, stderr) => fail(new Error(`Программа Codex завершилась до ответа (код выхода ${code ?? "нет"}). ${stderr.replace(/\s+/g, " ").trim().slice(-240)}`.trim())),
  });
  const stop = () => fail(o.signal.reason);
  o.signal.addEventListener("abort", stop, { once: true });
  const turn = async () => {
    await rpc.call("initialize", { clientInfo: { name: "jarvis", title: "Jarvis", version: "1" }, capabilities: null }, 20e3);
    rpc.notice("initialized");
    const { account, problem } = accountOf(await rpc.call("account/read", { refreshToken: false }, 20e3));
    // Как у сессии: ответ о входе помнит готовность в обе стороны, иначе удачный вызов не снял бы прежнее «не вошёл»
    ctx.signedIn(!!account);
    if (!account) throw new SignInError("ChatGPT", "Профиль Codex у Jarvis не вошёл в ChatGPT.");
    if (problem) throw new Error(problem);
    const thread = await rpc.call("thread/start", {
      model: o.model, cwd: o.cwd, sandbox: "read-only", approvalPolicy: "untrusted", approvalsReviewer: "user", ephemeral: true, developerInstructions: o.system,
      config: { web_search: "disabled", ...NO_SKILLS },
    }, 60e3);
    const threadId = String(obj(thread.thread)?.id ?? "");
    if (!threadId) throw new Error("Программа Codex не назвала id разговора.");
    o.signal.throwIfAborted();
    const effort = ctx.effectiveEffort(o.model, o.effort || null);
    if (!effort) throw new Error("У модели нет обычного уровня мышления для служебного вызова.");
    await rpc.call("turn/start", { threadId, serviceTierForTurn: "default", input: [{ type: "text", text: o.prompt, text_elements: [] }], outputSchema: o.schema, effort }, 60e3);
    return answer;
  };
  try {
    return jsonObject(await Promise.race([answer, turn()]));
  } finally {
    o.signal.removeEventListener("abort", stop);
    rpc.end();
    if (pid) killTree(ctx.d, pid);
  }
}
