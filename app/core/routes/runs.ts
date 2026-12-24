// Запуски: лента, старт, сообщения и карточки, предложения и опросы Джарвиса, черновики правок консультантов.
import { messageText, type Control } from "../control.ts";
import type { DraftAction } from "../drafts.ts";
import { fail } from "../errors.ts";
import { idList, str, type Call, type Route } from "../http.ts";
import { maskVault } from "../redact.ts";
import type { Decision, Mode } from "../runner.ts";
import { stepFor } from "../transcript.ts";

type Run = ReturnType<Control["get"]>;

export interface RunDeps {
  control: Pick<Control,
    | "list" | "get" | "models" | "runFallbacksValue" | "startWorker" | "runRoute" | "answerProposal" | "pickAction" | "answerSurvey" | "closeSurvey"
    | "pauseHeavy" | "resumeCut" | "handoverRun" | "resolveReport" | "startAnyway" | "acceptResult" | "sendRun" | "decide" | "stopRun" | "revokeGrant" | "setMode">;
  /** Файл транскрипта сессии или null. */
  fileFor: (sessionId: string, cwd?: string) => string | null;
}

const RUN = "/api/runs/([\\w-]+)";
const MODES: readonly string[] = ["plan", "default", "acceptEdits", "auto"] satisfies Mode[];
const isMode = (v: unknown): v is Mode => typeof v === "string" && MODES.includes(v);

export function runRoutes({ control, fileFor }: RunDeps): Route[] {
  /** Уровень: нет поля — из настроек, пустая строка — «по умолчанию»; годность для модели проверяет старт. */
  const effort = (v: unknown) => (v === undefined ? undefined : str(v, 20));
  /** Резервы: нет поля — резервы вкладки Джарвиса, список (и пустой) — резервы этого запуска. */
  const fallbacks = (v: unknown) => (v === undefined ? {} : { fallbacks: control.runFallbacksValue(v) });

  /** Действие над запуском: ответ — его новый вид. */
  const action = (name: string, act: (run: Run, b: Call["b"]) => unknown): Route => ({
    method: "POST", path: `${RUN}/${name}`,
    run: async ({ at, b }) => {
      const run = control.get(at[0]);
      await act(run, b);
      return { ok: true, view: run.view() };
    },
  });

  return [
    { method: "GET", path: "/api/runs", need: "open", run: () => control.list() },
    {
      method: "GET", path: RUN, need: "open",
      run: ({ at }) => {
        const r = control.get(at[0]);
        return { view: r.view(), items: r.items, rev: r.rev };
      },
    },
    {
      // Полный шаг запуска по клику владельца: вход и вывод целиком из транскрипта сессии. Журнал запуска и снимок панели
      // держат только превью; полные данные читаются по запросу и никуда не сохраняются. Значения хранилища закрыты до обрезки.
      method: "GET", path: `${RUN}/steps/([\\w-]{1,100})`,
      run: ({ at: [id, step] }) => {
        const r = control.get(id);
        const v = r.view();
        const it = r.items.find((x) => x.k === "tool" && x.id === step);
        const file = v.sessionId ? fileFor(v.sessionId, v.cwd) : null;
        return stepFor(v.sessionId, file, step, it?.k === "tool" ? it.status !== "run" : undefined, maskVault);
      },
    },
    {
      method: "POST", path: "/api/runs",
      run: async ({ b }) => {
        await control.models(); // модели проверяются по списку Claude Code — он должен быть загружен
        const run = control.startWorker({
          projectId: str(b.projectId, 300), task: messageText(b.task), title: str(b.title, 120), model: str(b.model, 40), effort: effort(b.effort),
          mode: str(b.mode, 20), attachments: idList(b.attachments), browser: b.browser === true, ...fallbacks(b.fallbacks),
        });
        return { runId: run.id };
      },
    },
    {
      // Что будет с запуском из окна новой сессии: модель старта и причина резерва. Только чтение, модель не вызывается
      method: "POST", path: "/api/runs/route",
      run: async ({ b }) => {
        await control.models();
        return control.runRoute({ model: str(b.model, 40), mode: str(b.mode, 20), browser: b.browser === true, ...fallbacks(b.fallbacks) });
      },
    },
    // «Продолжить оборванные» — карточка после перезапуска ядра: исполнители продолжают волнами по брони памяти
    { method: "POST", path: "/api/runs/resume-cut", run: ({ b }) => control.resumeCut(str(b.itemId, 80)) },
    // «Приостановить самых тяжёлых» — кнопка владельца в тревоге памяти: мягкая пауза по всем ведущим (docs/boundaries/workers.md)
    { method: "POST", path: "/api/machine/pause", run: () => control.pauseHeavy("owner") },

    {
      method: "POST", path: `${RUN}/send`,
      run: ({ at, b }) => {
        const run = control.get(at[0]);
        // Куда ушла реплика: после автопересменки — в новый разговор ведущего, панель переходит на него
        const target = control.sendRun(run.id, ...message(b));
        return { ok: true, view: target.view(), ...(target.id !== run.id ? { runId: target.id } : {}) };
      },
    },
    action("decide", (run, b) => control.decide(run.id, str(b.itemId, 60), decision(b.decision))),
    action("interrupt", (run) => run.interrupt()),
    action("stop", (run) => control.stopRun(run.id)),
    action("mode", (run, b) => {
      if (!isMode(b.mode)) throw fail("Недопустимый режим");
      // возможности программы и захват папки — как при старте (core/claim.ts)
      return control.setMode(run.id, b.mode);
    }),
    // Отзыв разрешения «до конца запуска»: только сужает то, что идёт без карточки
    action("revoke", (run, b) => control.revokeGrant(run.id, str(b.tool, 200))),
    // «Передать Джарвису»: исполнитель закрытого помощника переходит к Джарвису. Модель не зовётся (docs/boundaries/leads.md)
    action("handover", (run) => control.handoverRun(run.id)),
    // «Запустить всё равно»: запуск ждал исполнителя другого ведущего в своём проекте (docs/boundaries/workers.md)
    action("anyway", (run, b) => control.startAnyway(run.id, typeof b.guard === "string" ? b.guard : undefined, typeof b.expected === "string" ? b.expected : "")),
    action("resolve-report", (run, b) => control.resolveReport(run.id, str(b.reportId, 120), str(b.attempt, 80))),
    action("accept-result", (run, b) => control.acceptResult(run.id, str(b.resultId, 80))),

    {
      method: "POST", path: "/api/proposals",
      run: async ({ b }) => {
        await control.models();
        const w = control.answerProposal(str(b.runId, 40), str(b.itemId, 60), b.accept === true, { model: str(b.model, 40) || undefined, mode: str(b.mode, 20) || undefined, effort: effort(b.effort) });
        return { runId: w?.id ?? null };
      },
    },
    { method: "POST", path: "/api/actions", run: ({ b }) => ({ ok: true, action: control.pickAction(str(b.runId, 40), str(b.itemId, 60), Number(b.index)) }) },
    // Лист опроса Джарвиса: ответ уходит ему сообщением владельца, закрытие хода не начинает
    { method: "POST", path: "/api/surveys/([\\w-]{8,60})/answer", run: ({ at, b }) => (control.answerSurvey(at[0], b), { ok: true }) },
    { method: "POST", path: "/api/surveys/([\\w-]{8,60})/close", run: ({ at }) => (control.closeSurvey(at[0]), { ok: true }) },
  ];
}

/** Сообщение владельца: текст и вложения. С вложением текст не обязателен: скриншот без подписи — тоже сообщение. */
export function message(b: Call["b"]): [text: string, files: string[]] {
  const text = messageText(b.text);
  const files = idList(b.attachments);
  if (!text && !files.length) throw fail("Пустое сообщение");
  return [text, files];
}

/** Ответ владельца на карточку. */
function decision(raw: unknown): Decision {
  if (!raw) throw fail("Нет решения");
  const d = raw as Record<string, unknown>;
  if (d.kind === "permission") return { kind: "permission", allow: d.allow === true, always: d.always === true, forRun: d.forRun === true };
  if (d.kind === "ask") return { kind: "ask", answers: Object.fromEntries(Object.entries(d.answers ?? {}).map(([k, v]) => [str(k, 500), str(v, 2000)])) };
  // Утверждённый план в режим плана не возвращается
  if (d.kind === "plan") return { kind: "plan", approve: d.approve === true, mode: isMode(d.mode) && d.mode !== "plan" ? d.mode : undefined, feedback: str(d.feedback, 4000) || undefined };
  throw fail("Неизвестное решение");
}

export interface DraftDeps {
  view: (id: string) => unknown;
  decide: (id: string, action: DraftAction) => unknown;
}

/** Черновик правок: дифф для карточки и клик владельца. Дифф — это код проекта, а запись в проект — его действие: оба закрыты. */
export function draftRoutes(d: DraftDeps): Route[] {
  return [
    { method: "GET", path: "/api/drafts/([a-f0-9]{16})", run: ({ at }) => d.view(at[0]) },
    { method: "POST", path: "/api/drafts/([a-f0-9]{16})/(apply|revert|decline)", run: ({ at }) => d.decide(at[0], at[1] as DraftAction) },
  ];
}
