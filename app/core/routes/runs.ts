// Запуски: лента, старт, сообщения, предложения и опросы Джарвиса, черновики правок консультантов. Ответы на карточки —
// decisions.ts, справки у живой программы — live.ts.
import { messageText, type Control } from "../control.ts";
import type { ChangesDesk } from "../changes-desk.ts";
import { crossReview, returnFindings } from "../cross-review.ts";
import { codexBrief } from "../history-codex.ts";
import type { SessionRecord } from "../history.ts";
import type { DraftAction } from "../drafts.ts";
import { validEffort } from "../effort.ts";
import { creditsAway, longAction, longAway, longCredits } from "./long.ts";
import { RUN_SWITCHES, cleanSwitches, type TurnSettings } from "../engines/modes.ts";
import { fail } from "../errors.ts";
import { idList, str, type Call, type From, type Route } from "../http.ts";
import { Once } from "../once.ts";
import { maskVault } from "../redact.ts";
import type { Mode } from "../runner.ts";
import { stepFor } from "../transcript.ts";

type Run = ReturnType<Control["get"]>;

export interface RunDeps {
  changesDesk?: ChangesDesk;
  record?: (id: string) => SessionRecord | undefined;
  control: Pick<Control,
    | "engines" | "engineProblem" | "topProblem" | "launchProblem" | "sendWorker"
    | "list" | "priorReview" | "get" | "models" | "runFallbacksValue" | "startWorker" | "resumeFrom" | "resumeView" | "runRoute" | "answerProposal" | "pickAction" | "answerSurvey" | "closeSurvey"
    | "pauseHeavy" | "resumeCut" | "handoverRun" | "resolveReport" | "startAnyway" | "acceptResult" | "sendRunTurn" | "stopRun" | "setMode" | "setRunEffort" | "setRunSwitch">;
  /** Файл транскрипта сессии или null. */
  fileFor: (sessionId: string, cwd?: string) => string | null;
}

const RUN = "/api/runs/([\\w-]+)";
const MODES: readonly string[] = ["plan", "default", "acceptEdits", "auto"] satisfies Mode[];
export const isMode = (v: unknown): v is Mode => typeof v === "string" && MODES.includes(v);

/** Действие над запуском: ответ — его новый вид. Издалека открыты все: какую карточку нельзя разрешить, судит RunCards. */
export const runAction = (control: Pick<Control, "get">, name: string, act: (run: Run, b: Call["b"], from: From) => unknown): Route => ({
  method: "POST", away: "open", path: `${RUN}/${name}`,
  run: async ({ at, b, from }) => {
    const run = control.get(at[0]);
    await act(run, b, from);
    return { ok: true, view: run.view() };
  },
});

export function runRoutes({ control, fileFor, record, changesDesk }: RunDeps): Route[] {
  /** Уровень: нет поля — из настроек, пустая строка — «по умолчанию»; годность для модели проверяет старт. */
  const effort = (v: unknown) => (v === undefined ? undefined : str(v, 20));
  /** Резервы: нет поля — резервы вкладки Джарвиса, список (и пустой) — резервы этого запуска. */
  const fallbacks = (v: unknown) => (v === undefined ? {} : { fallbacks: control.runFallbacksValue(v) });
  /** Переключатели запуска. Незнакомый — отказ: молча пропущенный обманул бы владельца. */
  const modes = (v: unknown): { modes?: string[] } => {
    if (v === undefined) return {};
    const list = cleanSwitches(v);
    if (!Array.isArray(v) || list.length !== v.length) throw fail(`Переключатели запуска — список из ${RUN_SWITCHES.join(", ")}`);
    return { modes: list };
  };

  const action = (name: string, act: Parameters<typeof runAction>[2]) => runAction(control, name, act);
  /** Сообщения с номером отправки: повтор после замка или обрыва связи получает ответ первого раза. */
  const sent = new Once<unknown>();

  return [
    { method: "POST", away: "open", path: "/api/sessions/([\\w-]+)/brief",
      run: ({ at }) => codexBrief(record?.(at[0])) },
    { method: "GET", away: "open", path: `${RUN}/cross-review`,
      run: ({ at, url }) => crossReview(control, changesDesk, control.get(at[0]), url.searchParams.get("result") ?? "") },
    { method: "POST", away: "open", path: `${RUN}/cross-review`,
      run: ({ at, b }) => crossReview(control, changesDesk, control.get(at[0]), str(b.resultId, 80), true) },
    action("return-findings", (run, b) => returnFindings(control, run, str(b.resultId, 80), str(b.reviewId, 80), str(b.revision, 80))),
    { method: "GET", away: "open", path: "/api/runs", need: "open", run: () => control.list() },
    {
      method: "GET", away: "open", path: RUN, need: "open",
      run: ({ at }) => {
        const r = control.get(at[0]);
        return { view: r.view(), items: r.items, rev: r.rev };
      },
    },
    {
      // Полный шаг запуска по клику владельца: вход и вывод целиком из транскрипта сессии. Журнал запуска и снимок панели
      // держат только превью; полные данные читаются по запросу и никуда не сохраняются. Значения хранилища закрыты до обрезки.
      method: "GET", away: "open", path: `${RUN}/steps/([\\w-]{1,100})`,
      run: ({ at: [id, step] }) => {
        const r = control.get(id);
        const v = r.view();
        const it = r.items.find((x) => x.k === "tool" && x.id === step);
        const file = v.sessionId ? fileFor(v.sessionId, v.cwd) : null;
        return stepFor(v.sessionId, file, step, it?.k === "tool" ? it.status !== "run" : undefined, maskVault);
      },
    },
    {
      method: "POST", away: creditsAway(longCredits), path: "/api/runs",
      run: async ({ b }) => {
        await control.models(); // модели проверяются по списку Claude Code — он должен быть загружен
        // Продолжение сессии из истории: из запроса берутся только id, папку и проект находит ядро по своей записи
        const sessionId = str(b.sessionId, 100);
        const from = sessionId ? await control.resumeFrom(sessionId, str(b.at, 100) || undefined) : undefined;
        const turn = turnOf(b.turn);
        if (turn?.effort || (turn?.speed && turn.speed !== "fast")) throw fail("Для первого хода можно выбрать скорость «Быстро»");
        const run = control.startWorker({
          long: b.long,
          ...(turn?.speed === "fast" ? { speed: turn.speed } : {}),
          ...(turn?.word === false ? { word: false as const } : {}),
          ...(from ? { from } : {}), ...(b.codexBrief === true ? { composed: true } : {}),
          projectId: str(b.projectId, 300), task: messageText(b.task), title: str(b.title, 120), model: str(b.model, 40), effort: effort(b.effort),
          mode: str(b.mode, 20), attachments: idList(b.attachments), browser: b.browser === true, ...fallbacks(b.fallbacks), ...modes(b.modes),
        });
        return { runId: run.id };
      },
    },
    {
      // Что будет с запуском из окна новой сессии: модель старта и причина резерва. Только чтение, модель не вызывается
      method: "POST", away: "open", path: "/api/runs/route",
      run: async ({ b }) => {
        await control.models();
        return control.runRoute({ model: str(b.model, 40), mode: str(b.mode, 20), browser: b.browser === true, ...fallbacks(b.fallbacks), ...(b.resumes === undefined ? {} : { resumes: { tokens: Number(b.resumes) || null } }) });
      },
    },
    {
      // Можно ли продолжить сессию из истории и что при этом произойдёт. Только чтение, модель не вызывается
      method: "GET", away: "open", path: "/api/sessions/([\\w-]+)/resume", need: "open",
      run: ({ at, url }) => control.resumeView(at[0], url.searchParams.get("at") || undefined),
    },
    // «Продолжить оборванные» — карточка после перезапуска ядра: исполнители продолжают волнами по брони памяти
    {
      method: "POST", away: "open", path: "/api/runs/resume-cut",
      run: async ({ b }) => {
        await control.models(); // карточка видна раньше списков моделей, а без списка программа сошла бы за выключенную
        return control.resumeCut(str(b.itemId, 80));
      },
    },
    // «Приостановить самых тяжёлых» — кнопка владельца в тревоге памяти: мягкая пауза по всем ведущим (docs/boundaries/workers.md)
    { method: "POST", away: "open", path: "/api/machine/pause", run: () => control.pauseHeavy("owner") },

    {
      method: "POST", away: "open", path: `${RUN}/send`,
      run: ({ at, b }) => sent.run(b.sendId, async () => {
        const run = control.get(at[0]);
        // Куда ушла реплика: после автопересменки — в новый разговор ведущего, панель переходит на него
        const target = await control.sendRunTurn(run.id, ...message(b));
        return { ok: true, view: target.view(), ...(target.id !== run.id ? { runId: target.id } : {}) };
      }),
    },
    action("interrupt", (run) => run.interrupt()),
    // Один субагент или фоновая команда: ход агента идёт дальше
    action("stop-task", (run, b) => run.stopTask(str(b.task, 100))),
    action("stop", (run) => control.stopRun(run.id)),
    { ...action("long", longAction), away: longAway((id) => control.get(id)) },
    action("mode", (run, b) => {
      if (!isMode(b.mode)) throw fail("Недопустимый режим");
      // возможности программы и захват папки — как при старте (core/claim.ts)
      return control.setMode(run.id, b.mode);
    }),
    // Уровень мышления исполнителя на его странице; пустая строка — «по умолчанию»
    action("effort", (run, b) => {
      if (typeof b.effort !== "string") throw fail("Не указан уровень мышления");
      return control.setRunEffort(run.id, b.effort);
    }),
    // Переключатель запуска (Ultra Code) на его странице
    action("switch", (run, b) => {
      if (typeof b.id !== "string" || typeof b.on !== "boolean") throw fail("Не указан переключатель запуска: id и on");
      return control.setRunSwitch(run.id, b.id, b.on);
    }),
    // «Передать Джарвису»: исполнитель закрытого помощника переходит к Джарвису. Модель не зовётся (docs/boundaries/leads.md)
    action("handover", (run) => control.handoverRun(run.id)),
    // «Запустить всё равно»: запуск ждал исполнителя другого ведущего в своём проекте (docs/boundaries/workers.md)
    action("anyway", (run, b) => control.startAnyway(run.id, typeof b.guard === "string" ? b.guard : undefined, typeof b.expected === "string" ? b.expected : "")),
    action("resolve-report", (run, b) => control.resolveReport(run.id, str(b.reportId, 120), str(b.attempt, 80))),
    action("accept-result", (run, b) => control.acceptResult(run.id, str(b.resultId, 80))),

    {
      method: "POST", away: creditsAway((b) => b.accept === true && longCredits(b)), path: "/api/proposals",
      run: async ({ b }) => {
        await control.models();
        const w = control.answerProposal(str(b.runId, 40), str(b.itemId, 60), b.accept === true, { long: b.long, model: str(b.model, 40) || undefined, mode: str(b.mode, 20) || undefined, effort: effort(b.effort), fast: typeof b.fast === "boolean" ? b.fast : undefined, ...modes(b.modes) });
        return { runId: w?.id ?? null };
      },
    },
    { method: "POST", away: "open", path: "/api/actions", run: ({ b }) => ({ ok: true, action: control.pickAction(str(b.runId, 40), str(b.itemId, 60), Number(b.index)) }) },
    // Лист опроса Джарвиса: ответ уходит ему сообщением владельца, закрытие хода не начинает
    { method: "POST", away: "open", path: "/api/surveys/([\\w-]{8,60})/answer", run: ({ at, b }) => (control.answerSurvey(at[0], b), { ok: true }) },
    { method: "POST", away: "open", path: "/api/surveys/([\\w-]{8,60})/close", run: ({ at }) => (control.closeSurvey(at[0]), { ok: true }) },
  ];
}

/**
 * Сообщение владельца: текст, вложения и настройки одного хода (turn). С вложением текст не обязателен: скриншот без
 * подписи — тоже сообщение.
 */
export function message(b: Call["b"]): [text: string, files: string[], turn?: TurnSettings] {
  const text = messageText(b.text);
  const files = idList(b.attachments);
  if (!text && !files.length) throw fail("Пустое сообщение");
  return [text, files, turnOf(b.turn)];
}

/** Настройки хода из запроса; негодная форма — отказ: молча пропущенная настройка обманула бы владельца. */
function turnOf(raw: unknown): TurnSettings | undefined {
  if (raw === undefined || raw === null) return undefined;
  const { effort, speed, word, ...rest } = raw as Record<string, unknown>;
  // word бывает только false: включает режим само слово в тексте, а просьба его снять — от владельца
  if (typeof raw !== "object" || Object.keys(rest).length || (effort !== undefined && !validEffort(effort)) || (speed !== undefined && (typeof speed !== "string" || !/^[\w-]{1,40}$/.test(speed))) || (word !== undefined && word !== false))
    throw fail("Настройки хода — объект: effort, speed, word: false");
  const turn: TurnSettings = { ...(effort ? { effort } : {}), ...(speed ? { speed: speed as string } : {}), ...(word === false ? { word } : {}) };
  return Object.keys(turn).length ? turn : undefined;
}

export interface DraftDeps {
  view: (id: string) => unknown;
  decide: (id: string, action: DraftAction) => unknown;
}

/** Черновик правок: дифф для карточки и клик владельца. Дифф — это код проекта, а запись в проект — его действие: оба закрыты. */
export function draftRoutes(d: DraftDeps): Route[] {
  return [
    { method: "GET", away: "open", path: "/api/drafts/([a-f0-9]{16})", run: ({ at }) => d.view(at[0]) },
    { method: "POST", away: "open", path: "/api/drafts/([a-f0-9]{16})/(apply|revert|decline)", run: ({ at }) => d.decide(at[0], at[1] as DraftAction) },
  ];
}
