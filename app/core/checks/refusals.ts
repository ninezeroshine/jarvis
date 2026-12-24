// Отказы ядра управления несут код ответа сами: код не выводится из слов отказа, поэтому смена формулировки его не меняет,
// а ошибка без кода остаётся сбоем ядра. Здесь те отказы, у которых код раньше давала догадка по тексту или не давал никто.
import assert from "node:assert/strict";
import { failCode } from "../errors.ts";
import type { Run } from "../runner.ts";
import { init, makeControl, ok, tick } from "./kit.ts";

const code = async (fn: () => unknown): Promise<number | null> => {
  try {
    await fn();
  } catch (e) {
    return failCode(e);
  }
  throw new Error("отказа не было");
};

export async function refusals() {
  const { c, sdk } = makeControl();
  await c.models();
  const base = { projectId: "doc:demo", task: "Проверь сборку", model: "claude-haiku-5-5", mode: "default", role: "work" as const };
  const start = (over: Record<string, unknown>) => () => c.startWorker({ ...base, ...over } as any);
  const wrong = {
    run: await code(() => c.get("нет")),
    project: await code(start({ projectId: "doc:нет" })),
    model: await code(start({ model: "нет-такой" })),
    mode: await code(start({ mode: "bypassPermissions" })),
    task: await code(start({ task: " " })),
    lead: await code(() => c.catalog.leadModelValue("нет-такой", "Джарвису")),
  };
  const talk = c.sendJarvis("Начнём");
  await tick();
  init(sdk.ctl as any, "talk");
  await tick();
  const card = await code(() => c.answerProposal(talk.id, "нет", true));
  const action = await code(() => c.pickAction(talk.id, "нет", 0));
  ok("отказы: неизвестные запуск, проект, модель, режим, задача, карточка и кнопка — 400 из самой ошибки, а не из слов", () => {
    assert.deepEqual(wrong, { run: 400, project: 400, model: 400, mode: 400, task: 400, lead: 400 });
    assert.deepEqual([card, action], [400, 400]);
  });

  const w: Run = c.startWorker({ ...base, parentRunId: null });
  await tick();
  init(sdk.ctl as any, "work");
  await tick();
  // git push — карточка владельца, у которой права «до конца запуска» нет
  const asked = sdk.ctl.options.canUseTool("Bash", { command: "git push origin main" }, { signal: new AbortController().signal });
  await tick();
  const open = w.items.find((x) => x.k === "permission" && x.state === "open")!;
  const forRun = await code(() => w.decide(open.id, { kind: "permission", allow: true, forRun: true }));
  const stillOpen = w.items.find((x) => x.id === open.id);
  w.decide(open.id, { kind: "permission", allow: false });
  await asked;
  const again = await code(() => w.decide(open.id, { kind: "permission", allow: false }));
  const grant = await code(() => w.revokeGrant("нет"));
  const program = await code(() => w.setModel("нет/такой"));
  const live = await code(() => w.setModel("claude-opus-5-5"));
  const stale = await code(start({ continuation: { runId: w.id, version: 1 } }));
  ok("отказы: карточка без права «до конца запуска» и закрытый запрос — 400, смена программы на ходу и устаревшее продолжение — 409", () => {
    assert.deepEqual([forRun, again, grant], [400, 400, 400]);
    assert.equal(stillOpen?.k === "permission" && stillOpen.state, "open", "отказ карточку не закрывает");
    assert.deepEqual([program, live, stale], [409, 409, 409]);
  });
  w.stop();
  talk.stop();
}
