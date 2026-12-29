// Инструменты ведущего (сервер jarvis): Джарвису и помощникам, в том числе в утреннем обходе. Старшие (scope: senior) —
// только Джарвису: общие настройки, статусы проектов и улучшения самого Jarvis. Порядок списка — порядок инструментов
// в подсказке модели.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ProposalItem, SettingsPatch } from "../contract.ts";
import { CONSULT } from "../consult.ts";
import { LETTER_MAX } from "../leads.ts";
import { gb } from "../machine.ts";
import { isSelf, paths } from "../paths.ts";
import { maskVault } from "../redact.ts";
import { ASK_MAX, plainTitle } from "../review.ts";
import { selfRoles } from "../role-desk.ts";
import { ROLES, ROLE_DEFS } from "../roles.ts";
import { canEdit, roleLabel, specCopy, stopWords, type Run } from "../runner.ts";
import type { SuggestedAction } from "../run-types.ts";
import { EFFORTS, type Effort } from "../effort.ts";
import { RUN_SWITCHES } from "../engines/modes.ts";
import { AUTONOMY_MODES, AUTO_CHAIN_MAX, PROJECT_STATUSES, type ProjectStatus } from "../schedule.ts";
import { SPEC, normalizeQuestions } from "../survey.ts";
import * as tasks from "../tasks.ts";
import { grantTicket } from "../vault.ts";
import { showFiles } from "./files.ts";
import { memoryTool } from "./memory.ts";
import { defineTool, done, no, type JarvisTool, type LeadCtx, type Shape } from "./types.ts";
import { SURVEY_HOW, SURVEY_QUESTION, SURVEY_SHAPE } from "./worker.ts";

/** Параметр mcp у dispatch_worker и propose_session: когда он нужен. */
const MCP_PARAM =
  "имена MCP-серверов владельца, которые исполнитель получит наверняка, в любой роли, в том числе разведка: ресерч через gemini-notebook-mcp, сайт через chrome-devtools (браузерный — только role work). Нужен, когда без сервера задача не пойдёт; неизвестное имя — отказ со списком доступных";
/** Адреса панели, которые ведущий может открыть владельцу (show) и дать кнопкой (suggest_actions). */
const ROUTE = /^#\/(monitor|projects|p\/[^\s#?]+|sessions|s\/[\w-]+|r\/[\w-]+|a\/[a-z0-9]{8}|arsenal|keys)?$/;
export const SURVEY_WAIT =
  "В этом ходе ты открыл лист опроса: работу и план по нему до ответов владельца не запускай. Закончи ход одной-двумя фразами — ответы придут следующим сообщением. Разведку (role: inspect), если она нужна для вопросов, запустить можно.";

/** Что Джарвис меняет у роли через self_config. */
const ROLE_EDIT = z.strictObject({ model: z.string().max(60).optional(), effort: z.enum(["default", ...EFFORTS]).optional() }).optional();

const cleanRunId = (runId: string) => runId.replace(/^#?\/r\//, "").trim();
/** Найти исполнителя по id из вызова; не найден — null. */
const findRun = (ctx: LeadCtx, id: string): Run | null => {
  try {
    return ctx.host.get(id);
  } catch {
    return null;
  }
};

const dispatchWorker = defineTool({
  name: "dispatch_worker",
  description: `Запустить агента-исполнителя в папке проекта. role: inspect — разведка только на чтение; plan — изучение и план, правок нет, план принимается без клика владельца, итог читаешь ты; work — правки и реализация; review — приёмка чужой работы: только чтение, в task — что поручали и какие файлы изменены. Стартует ли он сразу или запуск ляжет владельцу карточкой, решает ядро (режим автономности, утренний обход, лимиты, число запусков без реплики владельца) и говорит в ответе. Исполнители стартуют сразу, потолка числа нет: сколько запускать одновременно, решаешь по задаче; каждый — отдельный процесс на машине владельца и расход лимита подписки. Перед массовым запуском посмотри память в live_state (machine): тяжёлых исполнителей (сборка, dev-сервер, браузер) пускай волнами по 3–4: полтора десятка разом вешают машину. Ждёт старта тот, чей лимит подписки исчерпан, в чьей папке правит исполнитель другого ведущего или кому не хватает свободной памяти машины (с бронью под недавно стартовавших) или чей тяжёлый старт держит долгая загрузка процессора, — его ядро запустит само; задачу повторно не запускай. MCP-серверы ядро выбирает по делу: разведка и приёмка — без них; план — серверы из .mcp.json проекта; работа — они же, context7 и серверы владельца, названные в CLAUDE.md или AGENTS.md проекта или в задаче; браузерные — только с browser или по имени в задаче. Сервер, без которого задача не пойдёт, передай параметром mcp. Отчёт каждого исполнителя придёт тебе отдельным сообщением, как только он закончит, — остальных он не ждёт.`,
  shape: {
    project: z.string(),
    role: z.enum(["inspect", "plan", "work", "review"]).default("inspect"),
    task: z.string().min(10).describe("бриф: цель и что считается готовым; что уже найдено (файлы, строки, причина) и что исключено — без этого исполнитель тратит десятки шагов на повтор твоей разведки"),
    title: z.string().max(80).optional(),
    model: z.string().max(60).optional().describe("модель исполнителя; обычно не называй: без параметра ядро берёт модель роли из настроек владельца (live_state, поле roles), а у порога лимита — легче. Называешь — ссылкой на уровень, а не именем: ссылка переживает новую версию модели. Ссылки основной программы — в live_state, поле modelTiers (ref), остальных включённых владельцем — в поле workerModels"),
    effort: z.enum([...EFFORTS, "ultra", "persistent"]).optional().describe("уровень мышления под задачу; без параметра — уровень из настроек владельца. Выше уровень — глубже и дороже по лимиту; ultra и persistent (долгая работа) — всегда карточка владельцу"),
    speed: z.literal("fast").optional().describe("ускорение ответа на первый ход; всегда карточка владельцу"),
    modes: z.array(z.enum(RUN_SWITCHES)).max(RUN_SWITCHES.length).optional().describe("ultracode — исполнитель (role work) раздаёт крупную работу агентам; быстро тратит лимит, поэтому всегда карточка владельцу"),
    mode: z.enum(["plan", "default", "acceptEdits", "auto"]).optional(),
    why: z.string().optional(),
    writeFiles: z.array(z.string().min(1).max(512)).max(64).optional().describe("Если файлы правок известны, укажи пути от корня проекта. При параллельной работе ядро поставит пересекающиеся правки в очередь."),
    attachments: z.array(z.string()).max(10).optional().describe("id вложений владельца, которые исполнитель должен увидеть в первом сообщении: изображения, PDF, небольшой текст"),
    files: z.array(z.string()).max(10).optional().describe("id вложений, которые нужны исполнителю файлом: ядро положит копии в <проект>/.jarvis-inbox/. Не для ролей inspect и review"),
    browser: z.boolean().optional().describe("дать исполнителю браузер агентов (профиль Chrome «Агенты Jarvis» со входами владельца, сервер chrome-devtools): обход сайтов, проверка страницы в браузере. Только role work и только когда владелец включил браузер в настройках; сайты открываются без карточки, отправка файла с диска — с карточкой, кроме Турбо"),
    spec: z.string().max(60).optional().describe("id мини-ТЗ из mcp__jarvis__spec: ядро поставит ТЗ и ответы владельца дословно перед task"),
    mcp: z.array(z.string().min(1).max(80)).max(10).optional().describe(MCP_PARAM),
    continueOf: z.string().max(60).optional().describe("id закончившего исполнителя (#/r/<id>), чью работу продолжает этот запуск в том же проекте — обычно на модели другой программы, когда его подписку закрыла квота: ядро поставит перед task его задачу, последний отчёт и причину обрыва. Живого исполнителя продолжай через message_worker"),
  },
  scope: "lead",
  morning: true,
  run: async (a, { run, morning, host }) => host.dispatchRun(run, a, morning),
});

const attachment = defineTool({
  name: "attachment",
  description:
    "Открыть вложение по id из строки «[вложение <id> · …]» или полный отчёт исполнителя по id из строки «середина сокращена». Изображение вернётся картинкой, текст — страницей (page с 1, по 60 КБ); для PDF и остальных файлов — только описание. Нужен, чтобы прочитать большой текст и заново увидеть картинку после сжатия контекста или в новом разговоре. Путей к вложениям на диске у тебя нет: исполнителю вложение передаётся по id (attachments и files у dispatch_worker).",
  shape: { id: z.string().min(1).max(40), page: z.number().int().min(1).optional() },
  scope: "lead",
  morning: true,
  run: async ({ id, page }, { run, host }) => {
    if (!host.d.attachments) return no("Вложения сейчас недоступны.");
    if (!host.canReadAttachment(run, id.trim())) return no("Вложения с таким id нет в этом разговоре. Попроси владельца приложить файл.");
    return { ok: true, content: host.d.attachments.forTool(id.trim(), page) };
  },
});

const listWorkers = defineTool({
  name: "list_workers",
  description: "Твои исполнители, активные и недавние: id, проект, роль, статус, чем занят, ждёт ли решения владельца, короткий итог. Про исполнителей — сюда; сессии владельца вне панели, лимиты и уровни моделей — в live_state.",
  shape: {},
  scope: "lead",
  morning: true,
  run: async (_a, { lead, host }) => {
    const list = lead
      .workers()
      .sort((a, b) => b.updatedAt - a.updatedAt)
      .slice(0, 12);
    // Взведённые будильники вкладки и кого они держат до сброса: остановленных ведущий продолжает после сброса
    const alarms = host.alarms.brief(lead.id);
    const alarmTail = alarms.length ? `\n\nТвои будильники:\n${alarms.map((a) => `- ${a}`).join("\n")}` : "";
    if (!list.length) return done(`Исполнителей пока нет.${alarmTail}`);
    const pname = (id: string | null) => (id ? (host.d.projects().find((p) => p.id === id)?.name ?? id) : "—");
    return done(
      list
        .map((r) => {
          const wait = r.pendingSummary();
          const sheet = r.openSurvey();
          // ждущий ответов на лист стоит в idle, но его последняя реплика — «жду ответов», а не итог
          const tail = r.status === "idle" && !sheet ? r.lastReplyText(240).replace(/\s+/g, " ") : "";
          const asks = sheet ? ` · ждёт ответов владельца на свой опрос «${sheet.title}»: отвечает только владелец, не продолжай его` : "";
          // ждущий старта — с причиной (лимит, чужой исполнитель, память), как в ответе dispatch_worker
          const why = host.waitWords(r);
          // память и процессор дерева процессов запуска (core/resources.ts): кто держит машину
          const u = host.res?.usage(r.id);
          const load = u && u.procs ? ` · ${gb(u.bytes)} ГБ, процессов ${u.procs}${u.cpu !== null ? `, процессор ${u.cpu} %` : ""}${host.res!.isBraked(r.id) ? ", тормоз держит команды" : ""}` : "";
          return `- #/r/${r.id} · ${pname(r.projectId)} · ${r.role ? roleLabel(r.role) : "сессия"} · ${r.status}${why ? ` (${why})` : ""}${stopWords(r)}${load}${r.doing ? ` (${r.doing})` : ""}${wait ? ` · ждёт: ${wait}` : ""}${asks}${tail ? ` · итог: ${tail}` : ""}`;
        })
        .join("\n") + alarmTail,
    );
  },
});

const messageWorker = defineTool({
  name: "message_worker",
  description: "Отправить уточнение, поправку или продолжение задачи существующему агенту-исполнителю (по runId без #/r/). Занятому исполнителю сообщение дописывается к идущему ходу: он увидит его после текущего шага. Не обходит карточки разрешений.",
  shape: { runId: z.string().min(4).max(40), speed: z.literal("fast").optional().describe("ускорение ответа на один новый ход, каждый раз через карточку владельца"), text: z.string().min(3) },
  scope: "lead",
  morning: true,
  run: async ({ runId, speed, text: msg }, ctx) => {
    const { lead, morning, host } = ctx;
    const cleanId = cleanRunId(runId);
    const w = findRun(ctx, cleanId);
    if (!w) return no(`Исполнитель ${cleanId} не найден.`);
    if (w.kind !== "worker") return no("Это не агент-исполнитель.");
    const other = host.foreignWorker(lead, w);
    if (other) return no(other);
    const off = host.catalog.engineOff(w);
    if (off) return no(off);
    // На лист исполнителя отвечает только владелец: сообщение Джарвиса продолжило бы работу мимо его ответов
    const sheet = w.openSurvey();
    if (sheet) return no(`Исполнитель #/r/${w.id} ждёт ответов владельца на свой опрос «${sheet.title}»: отвечает только владелец, и его ответы продолжат исполнителя сами. Сообщение не отправлено. Если задача больше не нужна — stop_worker.`);
    if (host.limitBlocked(w.model)) return no(`${host.limitWords(w.model)} — продолжение этого исполнителя до сброса заблокировано. Исполнителей на модели другой подписки это не держит.`);
    // Продолжение исполнителя — такой же шаг без владельца, как новый запуск: те же предохранители, что в dispatchFromJarvis.
    if (morning && canEdit(w)) return no("Утренний обход не продолжает рабочие сессии без владельца. Напиши в сводке, что предлагаешь сделать.");
    const away = morning ? host.morningEngineProblem(w.model) : null;
    if (away) return no(away);
    // политика обхода отказывает раньше (jarvisGate); здесь — на случай, если вызов дойдёт мимо неё
    if (morning && host.engines.isTop(w.model)) return no(host.morningTopWords(w.model));
    if (lead.chainClosed())
      return no("Достигнут лимит автоматической цепочки без реплики владельца: продолжение исполнителя ждёт его ответа. Коротко скажи, что предлагаешь; кнопку «Продолжить» ядро покажет владельцу само.");
    // Состояние — до отправки: по нему ответ говорит Джарвису правду, когда исполнитель увидит сообщение.
    const was = { status: w.status, busy: w.isActive, doing: w.doing, paused: w.retryPending, resuming: w.resumePending, wrapping: w.wrapPending, wait: w.pendingSummary(), bg: w.bgWaiting };
    host.sendWorker(w, msg, [], [], undefined, "lead", msg, speed ? { speed } : undefined);
    // Поправка идущему ходу глубину его цепочки не уменьшает: ход мог начаться глубже, чем нынешний ход Джарвиса.
    lead.touch(w.id, was.busy);
    if (was.resuming) return done(`Исполнитель #/r/${w.id} стоял на паузе перед автопродолжением после лимита ходов: пауза снята, вместо продолжения от ядра новый ход начало твоё сообщение. Его итог придёт тебе автоматически.`);
    if (was.wrapping) return done(`Исполнитель #/r/${w.id} был остановлен на пределе шагов, и ядро собиралось попросить у него короткий отчёт: пауза снята, вместо отчёта новый ход начало твоё сообщение, инструменты в нём открыты. Его итог придёт тебе автоматически.`);
    if (was.paused) return done(`Исполнитель #/r/${w.id} стоял на паузе перед повтором после сбоя сервера модели: пауза снята, сообщение начало новый ход сейчас. Его итог придёт тебе автоматически.`);
    if (was.bg) return done(`Исполнитель #/r/${w.id} закончил ход и ждал свою фоновую команду (${was.bg}): твоё сообщение начало новый ход сейчас, команда идёт дальше. Итог придёт тебе автоматически.`);
    if (was.status === "waiting")
      return done(`Исполнитель #/r/${w.id} ждёт клика владельца (${was.wait ?? "карточка решения"}). Сообщение дописано к его ходу, но увидит он его только после решения владельца по карточке: карточку оно не закрывает и не обходит.`);
    if (was.status === "working")
      return done(`Исполнитель #/r/${w.id} занят (${was.doing ?? "работает"}): сообщение дописано к идущему ходу, он увидит его после текущего шага — не раньше. Если ход закончится в эти же секунды, сообщение начнёт следующий ход. Итог придёт тебе автоматически.`);
    const why = host.waitWords(w);
    if (why) return done(`Сообщение принято: исполнитель #/r/${w.id} ещё не стартовал — ${why}. Получит сообщение, когда стартует: ядро запустит его само.`);
    return done(`Сообщение передано исполнителю #/r/${w.id}. Когда он закончит ход, его итог придёт тебе автоматически.`);
  },
});

const stopWorker = defineTool({
  name: "stop_worker",
  description: "Остановить агента-исполнителя по runId.",
  shape: { runId: z.string().min(4).max(40) },
  scope: "lead",
  morning: true,
  run: async ({ runId }, ctx) => {
    const { lead, host } = ctx;
    const cleanId = cleanRunId(runId);
    const w = findRun(ctx, cleanId);
    if (!w) return no(`Исполнитель ${cleanId} не найден.`);
    if (w.kind !== "worker") return no("Можно останавливать только агентов-исполнителей.");
    const other = host.foreignWorker(lead, w);
    if (other) return no(other);
    try {
      host.stopRun(w.id);
    } catch {
      return no(`Исполнитель ${cleanId} не найден.`);
    }
    return done(`Исполнитель #/r/${w.id} остановлен вместе со всеми процессами, которые он запустил, — и с сервером, поднятым для владельца, если такой был.`);
  },
});

// Мягкая пауза: любому ведущему для своих исполнителей; чужого — только Джарвис и только при тревоге памяти (решение
// владельца 12.12, своих — с будильниками 13.12)
const pauseWorker = defineTool({
  name: "pause_worker",
  description:
    "Мягко остановить своего исполнителя: ядро просит его сохранить работу коммитом, погасить свои процессы и закончить ход отчётом — работа не теряется, продолжить его можно message_worker. why — причина, её увидит исполнитель. При тревоге памяти (live_state → machine.alarm) тормоз ещё и держит его команды оболочки до возврата памяти; тогда Джарвис может остановить и исполнителя помощника — тот получит письмо. Самых тяжёлых видно в live_state → machine.runs. Остановить сразу, без отчёта, — stop_worker.",
  shape: { runId: z.string().min(4).max(40), why: z.string().max(300).optional() },
  scope: "lead",
  morning: true,
  run: async ({ runId, why }, { lead, host }) => {
    const text = host.pauseWorker(lead, runId, why);
    return text.startsWith("На паузе:") ? done(text) : { ok: false, text };
  },
});

// Будильник ведущего (core/alarms.ts): ядро следит за временем и окнами лимита и будит ведущего ходом само
const alarm = defineTool({
  name: "alarm",
  description:
    "Будильник: ядро само следит за условием и будит тебя ходом, когда оно сбылось, — без владельца и без твоего опроса. set — поставить; условие одно из трёх: время (at — ISO со смещением, или inMin — через сколько минут, не ближе 5), порог окна лимита (model — модель исполнителей, как в dispatch_worker; window — «5h», «weekly» или как окно зовёт программа; pct — процент) или сброс окна (model + window + reset: true). do: pause (только с pct) — на пороге ядро само мягко остановит твоих работающих исполнителей на моделях этого окна (сохранят работу и отчитаются), их отчёты подождут, и после подтверждённого сброса окна ты получишь один ход с перечнем остановленных — продолжишь незавершённых message_worker; do: wake (по умолчанию) — разбудит на пороге, onReset: true — и после сброса. cycles — сколько раз повторить цикл «порог — сброс» (1–6), ttlHours — срок жизни (24 по умолчанию, до 168). note — зачем ставишь: вернётся тебе в ходе по будильнику. list — твои будильники и окна лимита с нынешними замерами; cancel — снять по id. Ход по будильнику идёт на шаг глубже хода, который его поставил: лимит автоцепочки владельца действует. Будильник будит только твою вкладку. Пока мягкая остановка ждёт сброса, твои новые и продолженные исполнители на моделях окна тоже ждут его. Исполнитель, оборванный квотой, попадает в перечень такого будильника сам.",
  shape: {
    action: z.enum(["set", "list", "cancel"]),
    id: z.string().max(20).optional(),
    note: z.string().max(300).optional(),
    at: z.string().max(40).optional(),
    inMin: z.number().min(1).max(10080).optional(),
    model: z.string().max(80).optional(),
    window: z.string().max(30).optional(),
    pct: z.number().min(1).max(100).optional(),
    reset: z.boolean().optional(),
    do: z.enum(["wake", "pause"]).optional(),
    onReset: z.boolean().optional(),
    cycles: z.number().int().min(1).max(6).optional(),
    ttlHours: z.number().gt(0).max(168).optional(),
  },
  scope: "lead",
  morning: "В утреннем обходе будильники не ставятся и не снимаются: владельца рядом нет. Что стоит отследить, напиши в сводке.",
  run: async (a, { lead, host }) => {
    if (a.action === "list") return done(host.alarms.listText(lead.id));
    if (a.action === "cancel") {
      if (!a.id?.trim()) return no("Назови id будильника (его даёт action: list).");
      const r = host.alarms.cancel(a.id, lead.id);
      return r.ok ? done(r.text) : no(r.text);
    }
    // Ход по будильнику — шаг цепочки без владельца: в ходе с исчерпанным лимитом новый будильник её бы продолжил
    if (lead.chainClosed()) return no("Лимит автоцепочки исчерпан: в этом ходе будильник не ставится — он продолжил бы цепочку без владельца. Скажи владельцу, что предлагаешь отследить.");
    const { action: _a, id: _i, ...inp } = a;
    const r = host.alarms.set(lead.id, lead.turnDepth, inp);
    return r.ok ? done(r.text) : no(r.text);
  },
});

const liveState = defineTool({
  name: "live_state",
  description:
    "Живое состояние системы: сессии владельца вне панели, запуски из панели с ожидающими решениями, на чём сейчас идут роли исполнителей (roles), уровни моделей основной подписки (modelTiers: какая модель на каждом, порог старшей, консультаций на запуск), модели остальных включённых подписок (workerModels), лимиты: недельный, который меряет ядро (weeklyLimit), отдельные лимиты моделей (modelLimits: у старшей он свой и кончается раньше общего) и лимиты, которые отдают сами программы (engineLimits, окна 5 часов и неделя; не ниже engineGuardPct запуск на модели группы ляжет карточкой), машина владельца (machine: свободная память, процессор, самые тяжёлые процессы, alarm — идёт ли тревога памяти, reservedGb — бронь под недавно стартовавших, runs — память, процессы и процессор дерева каждого запуска; ниже memFloorGb плюс бронь новые исполнители ждут старта) — смотри её перед массовым запуском. У каждого лимита — когда он измерен: старому замеру не верь, пустой список значит «ещё не измерен», а не ноль. Только про своих исполнителей — list_workers: он короче.",
  shape: {},
  scope: "lead",
  morning: true,
  run: async (_a, { host }) => done(JSON.stringify(await host.d.liveState(), null, 1)),
});

const projectFacts = defineTool({
  name: "project_facts",
  description:
    "Факты о проектах одной таблицей — отсюда, а не обходом папок через Glob и Read (один такой обход стоит как весь стартовый контекст): статус, этап, есть ли PROJECT.md, CLAUDE.md и память, под git ли (ветка, дата изменения), дата последней сессии, отстала ли карта, что нужно от владельца. Без аргументов — живые проекты из индекса (с картой, памятью или сессиями); projects — названные папки, в том числе без карты; include_archived — вместе с архивом.",
  shape: { projects: z.array(z.string().min(1)).max(60).optional(), include_archived: z.boolean().optional() },
  scope: "lead",
  morning: true,
  run: async ({ projects, include_archived }, { host }) => done(host.projectFacts(projects, include_archived === true)),
});

const refreshPages = defineTool({
  name: "refresh_pages",
  description:
    "Пересобрать страницы проектов и agent/INDEX.md из PROJECT.md, памяти проектов, git и истории; возвращает свежий индекс. В начале разговора не нужен: индекс в контексте свежий на этот момент, ядро само пересобирает его при изменениях в проектах. В долгом разговоре индекс в контексте — снимок его начала: зови, когда с тех пор прошли часы или проект заметно изменился и картина нужна свежей; отдельные факты по проектам быстрее даёт project_facts.",
  shape: {},
  scope: "lead",
  morning: true,
  run: async (_a, { host }) => {
    const summary = await host.d.buildPages();
    let index = "";
    try {
      index = fs.readFileSync(path.join(paths.memory, "INDEX.md"), "utf8");
    } catch {
      // индекса ещё нет
    }
    return done(`${summary}\n\n${index}`);
  },
});

const searchSessions = defineTool({
  name: "search_sessions",
  description: "Найти сессии в истории по словам в заголовке, промптах и итогах. Возвращает дату, проект, заголовок и ссылку на страницу сессии.",
  shape: { query: z.string().min(2), limit: z.number().int().min(1).max(30).optional() },
  scope: "lead",
  morning: true,
  run: async ({ query, limit }, { host }) => done(host.d.searchSessions(query, limit ?? 12)),
});

const tasksTool = defineTool({
  name: "tasks",
  description: `Задачи владельца в agent/TASKS.md. list — открытые задачи; add — добавить в раздел; done — закрыть как сделанную; drop — снять как неактуальную (строка уходит в «Сделано» с пометкой «не актуально»); replace — заменить название задачи на to (проект и дата остаются); ask — приложить к пункту «Жду» варианты ответа questions, не меняя его текста (ask без questions — снять варианты). done, drop, replace и ask принимают в text точный адрес task:…@… из list (предпочтительно, проверяет версию), полную строку, уникальное название или однозначный фрагмент, иначе отказ со списком подходящих. Раздел «Жду» владелец видит на главном экране как «От тебя»: туда идёт всё, что ждёт его действия. Перед add в «Жду» посмотри list: пункт по той же теме обновляй через replace, а не добавляй второй, устаревший снимай через drop. Пункт, где исход не сводится к «сделано / не сделано» (проверка, выбор, «как вышло»), клади с questions. questions (у add и replace в «Жду» и у ask) — 1–${ASK_MAX} вопроса в формате листа опроса: владелец в разборе «От тебя» выбирает исход кликом, выбранное приходит тебе сообщением; вариант называет исход простыми словами. replace без questions снимает прежние варианты: пункт изменился.`,
  shape: {
    action: z.enum(["list", "add", "done", "drop", "replace", "ask"]),
    text: z.string().optional(),
    to: z.string().max(600).optional().describe("новое название задачи для replace"),
    section: z.enum(tasks.SECTIONS).optional(),
    project: z.string().optional(),
    questions: z.array(SURVEY_QUESTION).min(1).max(ASK_MAX).optional().describe("варианты ответа пункта «Жду»: что могло выйти по пункту"),
  },
  scope: "lead",
  morning: true,
  run: async ({ action, text: t, to, section, project, questions }, { lead, host }) => {
    const file = host.tasksFile();
    if (!file) return no("Папка памяти не задана: задачи недоступны.");
    if (action === "list")
      return done(
        tasks
          .list(file)
          .filter((x) => !x.done)
          .map((x) => `- [${x.section}] ${x.title}${x.project ? ` [[${x.project}]]` : ""}${x.author ? `, от «${x.author}»` : ""}${x.since ? `, с ${x.since}` : ""}${x.due ? `, срок ${x.due}` : ""}${x.ask ? ` · варианты: ${x.ask.map((q) => q.text).join(" / ")}` : ""} · ${x.ref}`)
          .join("\n") || "Открытых задач нет.",
      );
    if (!t) return no("Нужен текст задачи.");
    if (action === "replace" && !to?.trim()) return no("Для replace нужен новый текст в to.");
    if (questions && (action === "done" || action === "drop")) return no(`У ${action} вариантов ответа нет: пункт закрывается.`);
    if (questions && action === "add" && section !== "Жду") return no("Варианты ответа — только у пунктов «Жду»: добавь с section «Жду» или без questions.");
    // те же правила, что у листа опроса; строки модели — через маскировку значений хранилища
    const qs = questions ? normalizeQuestions(questions, maskVault, ASK_MAX) : null;
    if (questions && !qs?.length) return no("В questions нет ни одного вопроса с текстом.");
    try {
      let said = "";
      /** Строка, к которой прикладываются варианты (текст целиком), и её раздел. */
      let target = null as { section: string; text: string } | null;
      if (action === "add") {
        const day = tasks.today();
        // пункт помощника подписан его именем: разбор «От тебя» со словами уйдёт ему, а не Джарвису
        const author = lead.senior ? null : lead.name;
        const { added } = tasks.addEntry(section ?? "В работе", t, project ?? null, file, day, author);
        said = `Добавлено в «${section ?? "В работе"}».`;
        target = added;
      } else if (action === "ask") {
        target = tasks.findText(fs.readFileSync(file, "utf8"), t);
        if (target.section !== "Жду") return no(`Задача «${plainTitle(target.text).slice(0, 80)}» не в «Жду»: варианты ответа — только у пунктов «Жду».`);
        said = qs ? `К пункту приложены варианты ответа: ${qs.length}.` : "Варианты ответа у пункта сняты.";
      } else
        tasks.edit(file, (md) => {
          if (action === "replace") {
            const r = tasks.replaceIn(md, t, to!);
            said = `Задача «${r.before}» теперь называется «${r.after}».`;
            target = r.line;
            return r.md;
          }
          const r = action === "drop" ? tasks.dropIn(md, t) : tasks.completeIn(md, t);
          said = action === "drop" ? `Задача «${r.title}» снята как неактуальная.` : `Задача «${r.title}» закрыта и перенесена в «Сделано».`;
          return r.md;
        });
      if (target && (action === "ask" || qs)) {
        if (qs && target.section !== "Жду") said += " Варианты не приложены: пункт не в «Жду».";
        else tasks.setAsk(file, target.text, qs);
        if (qs && target.section === "Жду" && action !== "ask") said += ` Приложены варианты ответа: ${qs.length}.`;
      }
      // варианты закрытых, снятых и переписанных пунктов не остаются мусором
      const gone = tasks.pruneAsk(file);
      if (action === "replace" && Object.keys(gone).length && !qs) said += " Прежние варианты ответа сняты: пункт изменился. Если исход по-прежнему не «сделано / не сделано», приложи новые (ask).";
      host.d.emit("tasks", tasks.list(file));
      return done(said);
    } catch (e) {
      return no((e as Error).message);
    }
  },
});

const proposeSession = defineTool({
  name: "propose_session",
  description:
    "Предложить владельцу запуск в папке проекта, о котором он не просил: карточка с кнопкой «Запустить», запуск — только по его клику. Запуск по поручению владельца — dispatch_worker: там, где нужен клик, ядро положит такую же карточку само. project — имя проекта; mode plan (по умолчанию) — изучение и план, остальные — правки.",
  shape: {
    project: z.string(),
    task: z.string().min(10),
    title: z.string().max(80).optional(),
    model: z.string().max(60).optional().describe("модель запуска: ссылка на уровень из live_state (modelTiers, workerModels) или имя; без параметра — модель роли из настроек владельца"),
    effort: z.enum([...EFFORTS, "ultra"]).optional().describe("уровень мышления под задачу; без параметра — уровень из настроек владельца"),
    speed: z.literal("fast").optional().describe("ускорение ответа на первый ход. Как и Ultra, требует карточки владельца"),
    mode: z.enum(["plan", "default", "acceptEdits", "auto"]).optional(),
    why: z.string(),
    attachments: z.array(z.string()).max(10).optional().describe("id вложений владельца, которые исполнитель должен увидеть"),
    files: z.array(z.string()).max(10).optional().describe("id вложений, которые нужны исполнителю файлом в папке проекта"),
    browser: z.boolean().optional().describe("запуск с браузером владельца; только с правками (mode не plan) и когда владелец включил браузер в настройках"),
    spec: z.string().max(60).optional().describe("id мини-ТЗ из mcp__jarvis__spec: карточка покажет его текст, запуск получит ТЗ и ответы владельца перед task"),
    mcp: z.array(z.string().min(1).max(80)).max(10).optional().describe(MCP_PARAM),
  },
  scope: "lead",
  morning: true,
  run: async (a, { run, lead, host }) => {
    if (lead.surveyWaits) return no(SURVEY_WAIT);
    const missing = host.specMissing(run, (a.mode ?? "plan") === "plan" ? "plan" : "work", a.spec);
    if (missing) return no(missing);
    const spec = a.spec ? host.findSpec(run, a.spec) : null;
    if (a.spec && !spec) return no(`Мини-ТЗ ${a.spec} в этом разговоре не найдено: собери его через mcp__jarvis__spec.`);
    const p = host.findProject(a.project);
    if (!p) return no(`Проект «${a.project}» не найден. Похожие: ${host.similar(a.project).join(", ") || "нет"}.`);
    const named = host.catalog.namedModelProblem(a.model);
    if (named) return no(`Карточку не положил: ${named}`);
    // Клик по карточке запустит её ролью «план» в режиме plan или ролью «работа» (answerProposal): те же роль и проверка здесь
    const role = (a.mode ?? "plan") === "plan" ? "plan" : "work";
    let offer: ReturnType<typeof host.roles.offer>;
    let effort: Effort | null;
    try {
      offer = host.roles.offer(role, a.model);
      const unfit = host.catalog.launchProblem(offer.model, role, a.mode ?? "plan", !!a.browser);
      if (unfit) return no(`Карточку не положил: ${unfit}`);
      host.checked([...(a.attachments ?? []), ...(a.files ?? [])], run);
      if (a.browser) host.browserFor(role);
      effort = host.roles.effort(role, offer.model, a.effort);
      if (a.speed) {
        const why = host.catalog.turnRefusal(offer.model, { speed: a.speed }, role);
        if (why) return no(why);
      }
    } catch (e) {
      return no(`Карточку не положил: ${(e as Error).message}`);
    }
    const askBad = host.mcpAsk(p.path ?? "", role, a.mcp, offer.model);
    if (askBad) return no(`Карточку не положил: ${askBad}`);
    const item: ProposalItem = {
      k: "proposal",
      id: randomUUID(),
      t: Date.now(),
      projectId: p.id,
      project: p.name,
      task: a.task,
      title: a.title ?? a.task.slice(0, 60),
      model: offer.card,
      ...(a.speed ? { speed: a.speed } : {}),
      own: true,
      ...(effort ? { effort } : {}),
      mode: a.mode ?? "plan",
      why: a.why,
      state: "open",
      ...(a.attachments?.length ? { attachments: a.attachments } : {}),
      ...(a.files?.length ? { files: a.files } : {}),
      ...(a.browser ? { browser: true } : {}),
      ...(spec ? { spec: specCopy(spec) } : {}),
      ...(a.mcp?.length ? { mcp: a.mcp } : {}),
    };
    if (!host.addProposal(run, item)) return no("Такая карточка запуска уже лежит у владельца — второй раз не показываю. Не жди ответа в этом ходе.");
    return done("Карточка предложения показана владельцу. Запуск произойдёт, только если он нажмёт «Запустить». Не жди ответа в этом ходе.");
  },
});

const keys = defineTool({
  name: "keys",
  description:
    "Ключи API в хранилище владельца: id, имя переменной, сервис, метка, дата, срок действия (дата окончания и сколько дней осталось; менять срок может только владелец на #/keys) и в каких проектах выдан (файл, переменная, статус). Значений нет и не будет: добавляет и заменяет их только владелец на странице #/keys — нужна замена, открой ему её через show.",
  shape: {},
  scope: "lead",
  morning: true,
  run: async (_a, { host }) => done(await host.keys.keysText()),
});

const grantKey = defineTool({
  name: "grant_key",
  description:
    "Выдать ключ из хранилища проекту: ядро покажет владельцу карточку и после клика само запишет строку в .env проекта (по умолчанию .env.local, если он есть, иначе .env). key — id или имя ключа, project — имя проекта, file и var — по желанию. Файл, не закрытый от git, — отказ.",
  shape: { key: z.string().min(1).max(100), project: z.string().min(1), file: z.string().max(80).optional(), var: z.string().max(100).optional() },
  scope: "lead",
  morning: "В утреннем обходе ключи не выдаются.",
  run: async (a, { host }) => {
    try {
      const plan = host.keys.keyPlan(a);
      const id = grantTicket(plan);
      const ticket = host.keys.keyTickets.get(id);
      if (!ticket) return no("Выдача ключа идёт только через карточку владельца, а разрешения на эту выдачу нет. Если в файле что-то изменилось, вызови grant_key снова — владелец увидит новую карточку.");
      host.keys.keyTickets.delete(id);
      const { result } = await host.d.vault!.grant(plan.keyId, host.keys.keyProject(a.project), { file: plan.file, varName: plan.varName, replaceForeign: ticket.replaceForeign });
      return done(`Ключ ${plan.keyName} выдан проекту ${plan.project}: ${plan.file}, переменная ${plan.varName} — ${result}.`);
    } catch (e) {
      return no(`Не выдал: ${(e as Error).message}`);
    }
  },
});

const revokeKey = defineTool({
  name: "revoke_key",
  description: "Отозвать ключ у проекта: ядро покажет владельцу карточку и после клика уберёт строку из .env проекта. Строку, изменённую вручную, не трогает.",
  shape: { key: z.string().min(1).max(100), project: z.string().min(1) },
  scope: "lead",
  morning: "В утреннем обходе ключи не отзываются.",
  run: async (a, { host }) => {
    try {
      const { key, project } = host.keys.keyRevokeTarget(a);
      const id = `revoke|${key.id}|${project.id}`;
      if (!host.keys.keyTickets.has(id)) return no("Отзыв ключа идёт только через карточку владельца, а разрешения на этот отзыв нет.");
      host.keys.keyTickets.delete(id);
      const results = await host.d.vault!.revoke(key.id, project.id);
      return done(`Ключ ${key.name} отозван у ${project.name}: ${results.map((r) => `${r.file} — ${r.result}`).join("; ")}.`);
    } catch (e) {
      return no(`Не отозвал: ${(e as Error).message}`);
    }
  },
});

const consult = defineTool({
  name: "consult",
  description: (host) => host.d.consultants?.toolNote() ?? "Спросить внешнюю модель-консультанта. В этом ядре консультанты не подключены: инструмент ответит отказом.",
  shape: {
    consultant: z.string().min(1).max(40),
    question: z.string().min(10).max(CONSULT.question),
    context: z.string().max(CONSULT.context).optional(),
    effort: z.string().max(20).optional().describe("уровень мышления из списка консультанта; без параметра — уровень, который выбрал владелец"),
    conversation: z.string().max(80).optional().describe("идентификатор разговора из прошлого ответа этого инструмента: продолжить тот разговор"),
    project: z.string().max(200).optional().describe("имя проекта: консультант сможет читать её файлы (кроме секретов)"),
  },
  scope: "lead",
  morning: true,
  run: async (a, { run, morning, host }) => done(await host.draftDesk.consult(run, a, morning)),
});

const draft = defineTool({
  name: "draft",
  description: (host) => (host.d.drafts && host.d.consultants?.draftNote()) || "Попросить консультанта подготовить черновик правок в проекте. В этом ядре черновики не подключены: инструмент ответит отказом.",
  shape: {
    consultant: z.string().min(1).max(40),
    project: z.string().min(1).max(200).describe("имя проекта"),
    task: z.string().min(10).max(CONSULT.question).describe("что изменить и зачем"),
    context: z.string().max(CONSULT.context).optional(),
    effort: z.string().max(20).optional().describe("уровень мышления из списка консультанта; без параметра — уровень, который выбрал владелец"),
    conversation: z.string().max(80).optional().describe("идентификатор разговора из прошлого ответа draft или consult: поправить прошлый черновик"),
  },
  scope: "lead",
  morning: true,
  run: async (a, { run, morning, host }) => done(host.draftDesk.draft(run, a, morning)),
});

const tell = defineTool({
  name: "tell",
  description:
    "Письмо другому ведущему — Джарвису или помощнику — по имени. Письмо не будит адресата: от письма его ход не начнётся, он прочтёт письмо со своим ближайшим ходом — по реплике владельца, по кнопке «Разобрать сейчас» или по отчёту своего исполнителя. Ответа в этом ходе не жди. Срочное для владельца клади в «Жду» (tasks), а не в письмо.",
  shape: { to: z.string().max(60).describe("имя ведущего: «Джарвис» или имя помощника"), text: z.string().max(20000).describe(`текст письма по делу, до ${LETTER_MAX} знаков`) },
  scope: "lead",
  morning: "В утреннем обходе писем нет: что нужно помощнику, напиши в сводке владельцу.",
  run: async ({ to, text: body }, { lead, host }) => {
    try {
      const target = host.leads.tell(lead, to, maskVault(body));
      host.emitRuns();
      return done(`Письмо для «${target.name}» лежит в его вкладке непрочитанным. Он его не видит, пока у него не начнётся ближайший ход (реплика владельца, кнопка «Разобрать сейчас» или отчёт его исполнителя), поэтому ответа в этом ходе не будет.`);
    } catch (e) {
      return no(`Не отправил: ${(e as Error).message}`);
    }
  },
});

const show = defineTool({
  name: "show",
  description: "Открыть у владельца страницу панели: #/ — Джарвис, #/a/<id> — вкладка помощника, #/monitor — монитор, #/projects, #/p/<id проекта>, #/sessions, #/s/<id сессии>, #/r/<id запуска>, #/arsenal, #/keys — ключи API.",
  shape: { href: z.string() },
  scope: "lead",
  morning: true,
  run: async ({ href }, { host }) => {
    if (!ROUTE.test(href)) return no("Такого адреса в панели нет.");
    host.d.emit("navigate", { href }, true);
    return done(`Открыл ${href}.`);
  },
});

const selfConfig = defineTool({
  name: "self_config",
  description: `Изменить собственные настройки Джарвиса на лету: модель Джарвиса (jarvisModel), модель разведки (inspectModel) — лучше ссылкой на уровень (ref из modelTiers и workerModels в live_state), она переживает новую версию модели; модель и мышление любой роли — roles: { ${ROLES.join(", ")} }, у каждой model (пусто — «авто»; у consult только ссылка на уровень, без имени программы) и effort; поднять модель роли выше уровнем или отдать роль другой программе — карточка владельца, понизить на своей программе — сразу; уровни мышления — свой (jarvisEffort), исполнителей с ролью work и plan (workerEffort) и разведки (inspectEffort): default или ${EFFORTS.join(", ")}; режим автономности (delegate/inspect/propose), порог защиты лимита (50..100), лимит автоцепочки запусков без ответа владельца (autoChainLimit, 0..10) или расписание утреннего обхода. Уровень допуска (Обычный, Авто, Турбо) отсюда не меняется: его ставит только владелец в строке ввода. Основную подписку, выключатели программ и резервы ролей — тоже только он, в настройках. Понизить автономность или модель можно сразу; любое повышение (режим, лимит цепочки, порог лимита, модель роли выше уровнем или на другой программе, включение обхода) ждёт клика владельца — карточка появится сама, отдельно не спрашивай. Уровень мышления — не полномочия: меняется без клика владельца, но чем он выше, тем быстрее уходит лимит.`,
  shape: {
    jarvisModel: z.string().max(60).optional(),
    inspectModel: z.string().max(60).optional(),
    jarvisEffort: z.enum(["default", ...EFFORTS]).optional(),
    workerEffort: z.enum(["default", ...EFFORTS]).optional(),
    inspectEffort: z.enum(["default", ...EFFORTS]).optional(),
    // Чужое поле роли (резервы) — отказ схемы словами, а не молча потерянная правка
    roles: z.strictObject(Object.fromEntries(ROLES.map((id) => [id, ROLE_EDIT]))).optional(),
    autonomy: z.enum(AUTONOMY_MODES).optional(),
    limitGuardPct: z.number().int().min(50).max(100).optional(),
    autoChainLimit: z.number().int().min(0).max(AUTO_CHAIN_MAX).optional(),
    morningEnabled: z.boolean().optional(),
    morningTime: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).optional(),
  },
  scope: "senior",
  morning: true,
  run: async (a, { host }) => {
    if (!host.d.applySettings) return no("Изменение настроек из инструмента сейчас недоступно.");
    const patch: SettingsPatch = {};
    const roles = selfRoles(a);
    if (Object.keys(roles).length) patch.roles = roles;
    if (a.autonomy !== undefined) patch.autonomy = a.autonomy;
    if (a.limitGuardPct !== undefined) patch.limitGuardPct = a.limitGuardPct;
    if (a.autoChainLimit !== undefined) patch.autoChainLimit = a.autoChainLimit;
    if (a.morningEnabled !== undefined || a.morningTime !== undefined) {
      patch.morning = {
        ...(a.morningEnabled !== undefined ? { enabled: a.morningEnabled } : {}),
        ...(a.morningTime !== undefined ? { time: a.morningTime } : {}),
      };
    }
    try {
      const next = await host.d.applySettings(patch);
      const own = ROLES.flatMap((id) => {
        const { model, effort } = next.roles[id];
        return model || effort ? [`${ROLE_DEFS[id].title} — ${model || "авто"}, мышление ${effort || "авто"}`] : [];
      });
      return done(
        `Настройки обновлены: роли: ${[...own, own.length < ROLES.length ? `${own.length ? "остальные" : "все"} — авто` : ""].filter(Boolean).join("; ")}. Автономность=${next.autonomy}, стоп фона=${next.limitGuardPct}%, автоцепочка=${next.autoChainLimit}, обход=${next.morning.enabled ? next.morning.time : "выкл"}.`,
      );
    } catch (e) {
      return no(`Не удалось применить настройки: ${(e as Error).message}`);
    }
  },
});

const manageProjects = defineTool({
  name: "manage_projects",
  description: "Массово расставить статусы проектов (pinned — в фокусе ★, active — обычный, paused — на паузе, archived — в архиве). Обновляет панель и INDEX.md сразу.",
  shape: {
    updates: z
      .array(
        z.object({
          project: z.string().min(1),
          status: z.enum(PROJECT_STATUSES),
        }),
      )
      .min(1)
      .max(250),
  },
  scope: "senior",
  morning: true,
  run: async ({ updates }, { host }) => {
    if (!host.d.applyProjectStatuses) return no("Управление статусами проектов сейчас недоступно.");
    const resolved: { id: string; name: string; status: ProjectStatus }[] = [];
    const missing: string[] = [];
    for (const u of updates) {
      const p = host.findProject(u.project);
      if (!p) missing.push(u.project);
      else resolved.push({ id: p.id, name: p.name, status: u.status });
    }
    if (!resolved.length) return no(`Ни один проект не найден: ${missing.join(", ")}.`);
    await host.d.applyProjectStatuses(resolved.map(({ id, status }) => ({ id, status })));
    const counts: Record<string, number> = {};
    for (const r of resolved) counts[r.status] = (counts[r.status] ?? 0) + 1;
    const summary = Object.entries(counts)
      .map(([k, n]) => `${k}: ${n}`)
      .join(", ");
    return done(`Обновлено проектов: ${resolved.length} (${summary}).${missing.length ? ` Не найдены: ${missing.slice(0, 8).join(", ")}.` : ""}`);
  },
});

const EVOLUTION_FILE = path.join(paths.memory, "EVOLUTION.md");

/** Заголовок записи журнала: первое **…** в строке списка. В тексте записей те же слова встречаются и у чужих идей. */
const ideaTitle = (line: string) => /^\s*[-*]\s.*?\*\*(.+?)\*\*/.exec(line)?.[1]?.trim().toLowerCase();

/** Добавить идею самоулучшения в раздел «Предложения» файла agent/EVOLUTION.md. Идея с тем же заголовком есть — "dup", запись не удалась — "failed". */
export function appendEvolutionIdea(title: string, idea: string, scope: "ui" | "core" | "both", file = EVOLUTION_FILE): "written" | "dup" | "failed" {
  try {
    const cleanTitle = title.replace(/\*\*/g, "").replace(/\s+/g, " ").trim();
    const cleanIdea = idea.replace(/\s+/g, " ").trim();
    const day = new Date().toISOString().slice(0, 10);
    const entry = `- ${day} [${scope}] **${cleanTitle}** — ${cleanIdea}`;
    const md = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "# Эволюция Jarvis\n\n## Предложения\n\n## В работе\n\n## Применено\n";
    const lines = md.split(/\r?\n/);
    if (lines.some((l) => ideaTitle(l) === cleanTitle.toLowerCase())) return "dup";
    const at = lines.findIndex((l) => l.trim() === "## Предложения");
    if (at === -1) {
      lines.push("", "## Предложения", "", entry);
    } else {
      let ins = at + 1;
      while (ins < lines.length && !lines[ins]!.trim()) ins++;
      if (lines[ins]?.startsWith("- Пока пусто")) lines.splice(ins, 1, entry);
      else lines.splice(ins, 0, entry);
    }
    fs.writeFileSync(file, lines.join(md.includes("\r\n") ? "\r\n" : "\n"));
    return "written";
  } catch {
    // журнал эволюции — удобство, не должен срывать показ карточки: ведущий узнаёт о сбое из ответа инструмента
    return "failed";
  }
}

const proposeSelfUpgrade = defineTool({
  name: "propose_self_upgrade",
  description: "Предложить улучшение самого Jarvis (интерфейса, ядра или процессов): записывает идею в agent/EVOLUTION.md и показывает владельцу карточку безопасного запуска инженера на отдельной ветке.",
  shape: {
    title: z.string().min(4).max(80),
    idea: z.string().min(10).max(500),
    task: z.string().min(15),
    scope: z.enum(["ui", "core", "both"]).default("ui"),
    model: z.string().max(60).optional(),
  },
  scope: "senior",
  morning: true,
  run: async (a, { run, morning, host }) => {
    const p = host.d.projects().find((x) => x.path && isSelf(x.path));
    if (!p) return no("Проекта самого Jarvis пока нет в списке: ядро ещё обходит папки. Повтори через минуту.");
    const named = host.catalog.namedModelProblem(a.model);
    if (named) return no(named);
    // Журнал идей — в папке памяти, которую задал main.ts; без неё (так идут проверки) настоящий файл не трогается
    const saved = host.d.agentDir ? appendEvolutionIdea(a.title, a.idea, a.scope, path.join(host.d.agentDir, "EVOLUTION.md")) : null;
    const journal =
      saved === "written" ? "Идея записана в agent/EVOLUTION.md."
      : saved === "dup" ? "Идея с таким заголовком в agent/EVOLUTION.md уже есть — второй раз не записал."
      : "В agent/EVOLUTION.md идея НЕ записана: файл не записался, папки памяти нет на месте или она не задана.";
    let offer: ReturnType<typeof host.roles.offer>;
    try {
      offer = host.roles.offer("work", a.model);
    } catch (e) {
      return no(`${journal} Карточку не положил: ${(e as Error).message}`);
    }
    const effort = host.roles.effort("work", offer.model);
    const targetRun = morning ? host.jarvis() : run;
    const added = host.addProposal(targetRun, {
      k: "proposal",
      id: randomUUID(),
      t: Date.now(),
      projectId: p.id,
      project: p.name,
      task: a.task,
      title: `Улучшение Jarvis: ${a.title}`.slice(0, 76),
      own: true,
      model: offer.card,
      ...(effort ? { effort } : {}),
      // как у запуска по поручению владельца: рутину одобряет классификатор, опасное ядро шлёт на карточку
      mode: "auto",
      why: `${a.idea} (ветка jarvis-auto/..., с обязательными npm run check и npm run build)`,
      state: "open",
    });
    if (!added) return done(`${journal} Такая карточка запуска уже лежит у владельца — второй раз не показываю. Не жди ответа в этом ходе.`);
    return done(`${journal} Карточка запуска показана владельцу. Запуск пойдёт на отдельной ветке после его клика.`);
  },
});

const suggestActions = defineTool({
  name: "suggest_actions",
  description:
    "Показать под своим ответом 1–4 кнопки быстрых следующих шагов, чтобы владельцу не печатать «да» руками (не блокируют ход: он может кликнуть или написать текстом). У каждого действия: label, опционально hint, primary (выделить лаймом), и одно из: reply (текст ответа, который сразу уйдёт тебе), href (ссылка панели #/...) или action (focus_picker | new_session | handoff).",
  shape: {
    title: z.string().max(80).optional(),
    actions: z
      .array(
        z.object({
          label: z.string().min(2).max(60),
          hint: z.string().max(90).optional(),
          reply: z.string().max(500).optional(),
          href: z.string().max(200).optional(),
          action: z.enum(["focus_picker", "new_session", "handoff"]).optional(),
          primary: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(4),
  },
  scope: "lead",
  morning: true,
  run: async ({ title, actions }, { run, morning, host }) => {
    const clean: SuggestedAction[] = actions
      .map((a) => ({
        label: a.label.trim(),
        ...(a.hint ? { hint: a.hint.trim() } : {}),
        ...(a.reply ? { reply: a.reply.trim() } : {}),
        ...(a.href && ROUTE.test(a.href) ? { href: a.href } : {}),
        ...(a.action ? { action: a.action } : {}),
        ...(a.primary ? { primary: true } : {}),
      }))
      .filter((a) => a.reply || a.href || a.action);
    if (!clean.length) return no("Укажи у каждого действия reply, href или action.");
    const target = morning ? host.jarvis() : run;
    target.addItem({ k: "actions", id: randomUUID(), t: Date.now(), title: title?.trim() || undefined, items: clean });
    return done("Кнопки быстрых шагов показаны под твоим ответом.");
  },
});

const survey = defineTool({
  name: "survey",
  description: `Лист вопросов владельцу перед крупной расплывчатой задачей: ${SURVEY_HOW}`,
  shape: SURVEY_SHAPE,
  scope: "lead",
  morning: "В утреннем обходе опрос не открывается: владельца рядом нет. Вопросы положи в сводку и задачей в раздел «Жду».",
  run: async (a, { run, host }) => {
    const before = run.openSurvey()?.id;
    const said = host.openSurvey(run, a);
    const now = run.openSurvey();
    return { ok: !!now && now.id !== before, text: said };
  },
});

const spec = defineTool({
  name: "spec",
  description: `Мини-ТЗ после ответов владельца на опрос (или по его словам без опроса): ложится в ленту, вызов сразу возвращает id; ответы прикладываются только с опроса этой задачи; затем dispatch_worker (или propose_session) с параметром spec — ядро само поставит ТЗ и ответы владельца дословно перед задачей исполнителя. Каждое решение помечено происхождением: said — «твои слова», quote обязателен: точный фрагмент реплики или ответа владельца, ядро сверяет его дословно; chose — «твой выбор», вариант из листа; assumed — «додумал Джарвис»: пропущенный вопрос, «Реши сам» и то, о чём не спрашивал. Решение — одно действие или свойство результата, простыми словами; устройство кода не расписывай, его решит исполнитель. done — как владелец поймёт, что готово; out — что сознательно не делаем; open — что исполнитель решит по ходу.`,
  shape: {
    title: z.string().min(2).max(200),
    project: z.string().max(200).optional(),
    goal: z.string().min(5).max(2000).describe("что получит владелец, 1–2 фразы"),
    decisions: z
      .array(z.object({ text: z.string().min(2).max(1000), source: z.enum(["said", "chose", "assumed"]), quote: z.string().max(1000).optional() }))
      .min(1)
      .max(SPEC.decisions),
    out: z.array(z.string().max(600)).max(SPEC.list).optional(),
    done: z.array(z.string().max(600)).min(1).max(SPEC.list),
    open: z.array(z.string().max(600)).max(SPEC.list).optional(),
    survey: z.string().max(200).optional().describe("название (или id) опроса этой задачи: нужно, когда в разговоре несколько отвеченных опросов без ТЗ"),
  },
  scope: "lead",
  morning: "В утреннем обходе мини-ТЗ не собирается: опросов в нём нет.",
  // Исход — по ленте, как у листа опроса: ТЗ собрано, только если в ленте появилось новое; отказ — словами ядра
  run: async (a, { run, host }) => {
    const specs = () => run.items.filter((x) => x.k === "spec").length;
    const before = specs();
    const text = host.makeSpec(run, a);
    return { ok: specs() > before, text };
  },
});

/** Все инструменты ведущего в порядке подсказки. */
const LEAD_TOOLS = [
  dispatchWorker,
  attachment,
  listWorkers,
  messageWorker,
  stopWorker,
  pauseWorker,
  alarm,
  liveState,
  projectFacts,
  refreshPages,
  searchSessions,
  tasksTool,
  proposeSession,
  keys,
  grantKey,
  revokeKey,
  consult,
  draft,
  tell,
  show,
  showFiles,
  selfConfig,
  manageProjects,
  proposeSelfUpgrade,
  suggestActions,
  survey,
  spec,
] as unknown as JarvisTool<Shape, LeadCtx>[];

/** Имена старших инструментов: помощнику их сервер не даёт, а политика ведущего отказывает (jarvisGate). */
export const SENIOR_TOOLS: ReadonlySet<string> = new Set(LEAD_TOOLS.filter((t) => t.scope === "senior").map((t) => t.name));

/**
 * Инструменты ведущего: старшему — все, помощнику — без старших. memory — ведущему на программе без своих правил проекта
 * (traits.projectRules: false): у неё это единственный путь записи в agent/.
 */
export function leadTools(senior: boolean, o: { memory?: boolean } = {}): JarvisTool<Shape, LeadCtx>[] {
  return [...LEAD_TOOLS.filter((t) => senior || t.scope !== "senior"), ...(o.memory ? [memoryTool] : [])];
}
