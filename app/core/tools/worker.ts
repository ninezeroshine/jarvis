// Инструменты ядра у исполнителя (сервер owner): показ файлов и лист опроса владельцу, сообщение о проблеме среды. Кроме
// карточек и листа в ленте, заметки ведущему и пункта «Жду», они ничего не делают. Кому какой дан, решает ядро (workerInit в core/control.ts).
import { z } from "zod";
import { RUN_MIN } from "../alarms.ts";
import { SURVEY } from "../survey.ts";
import { showFiles } from "./files.ts";
import { defineTool, type JarvisTool, type Shape, type ToolCtx } from "./types.ts";

/** Как устроен лист: общая часть описания инструмента у Джарвиса и у исполнителя. */
export const SURVEY_HOW = `1–${SURVEY.questions} вопросов сразу, владелец отвечает в любом порядке — кликом, своими словами или голосом, может оставить вопрос тебе («Реши сам»). Ход не держит: лист ложится в ленту, ответы придут следующим сообщением владельца. Каждый вопрос — про одно и меняет то, что будет сделано; спрашивай через ситуацию и результат, простыми словами. kind: single — один вариант, multi — несколько, text — открытый (их не больше двух). Варианты 2–${SURVEY.options}, конкретные, цена варианта — в detail; «Другое», «Не знаю» и «Реши сам» не пиши — они на листе есть. recommended — номер варианта с 1 и причина в recommendedWhy. Известное не спрашивай с нуля: в intro «понял так: …» и вопрос на подтверждение. Одну-две развилки задавай через AskUserQuestion.`;

/** Вопрос листа — один у листа опроса и у вариантов ответа пункта «Жду»: приведение и проверка ответа общие. */
export const SURVEY_QUESTION = z.object({
  text: z.string().min(3).max(1000),
  why: z.string().max(600).optional().describe("зачем вопрос: что изменится от ответа"),
  kind: z.enum(["single", "multi", "text"]).default("single"),
  options: z.array(z.object({ label: z.string().max(300), detail: z.string().max(600).optional() })).max(10).optional(),
  recommended: z.number().int().min(1).max(10).optional(),
  recommendedWhy: z.string().max(600).optional(),
});

/** Схема листа — одна у Джарвиса и у исполнителя: лист, его проверка и разбор ответа общие. */
export const SURVEY_SHAPE = {
  title: z.string().min(2).max(200).describe("задача, по которой спрашиваешь, коротко"),
  intro: z.string().max(2000).optional().describe("что уже понял и зачем лист — 1–3 фразы"),
  project: z.string().max(200).optional(),
  questions: z.array(SURVEY_QUESTION).min(1).max(SURVEY.questions),
};

/** Сообщений о проблемах среды от одного запуска: дальше — отказ, остальное идёт в отчёт. Потолок от запуска, который пошёл по кругу. */
export const PROBLEMS_MAX = 5;
/** Описание инструмента report_problem: когда звать, что будет дальше и чем блокирующая проблема отличается от обойдённой. */
const PROBLEM_HOW = `Сообщить о проблеме среды, которая мешает работе: нет файла или папки, на которые опирается задача; не работает ключ или доступ; инструмент или команда падает или молча ничего не делает; правило или инструкция противоречит увиденному. Не для вопросов по задаче (они идут в отчёт или лист вопросов) и не для обычной ошибки в коде, которую чинишь сам. Ядро передаст сообщение ведущему с его ближайшим ходом; ход оно не держит. blocks: true — без этого задачу не закончить: владельцу добавится пункт «От тебя»; false — обошёл или обойдёшься, работа идёт. До ${PROBLEMS_MAX} сообщений на запуск. Значения ключей и паролей не пиши — только имена.`;
const PROBLEM_SHAPE = {
  what: z.string().min(10).max(2000).describe("что не так: какой файл, ключ, инструмент или команда и что именно произошло — одним-двумя предложениями"),
  tried: z.string().max(2000).optional().describe("что уже попробовал и чем кончилось"),
  blocks: z.boolean().optional().describe("true — без этого задачу не закончить; по умолчанию false"),
};

/** Лист опроса исполнителя: тем, у кого владелец рядом. Отказ листа (лист не открылся) — ok: false. */
const survey = defineTool<typeof SURVEY_SHAPE, ToolCtx>({
  name: "survey",
  description: `Лист вопросов владельцу, когда без его решений работа пойдёт не туда, а развилок несколько. Отвечает только владелец. ${SURVEY_HOW} После листа закончи ход.`,
  shape: SURVEY_SHAPE,
  scope: "worker",
  morning: true,
  run: async (a, { run, host }) => {
    const before = run.openSurvey()?.id;
    const said = host.openSurvey(run, a);
    const now = run.openSurvey();
    return { ok: !!now && now.id !== before, text: said };
  },
});

/** Сообщение о проблеме среды: каждому исполнителю ведущего, в том числе разведке и плану утреннего обхода. */
const reportProblem = defineTool<typeof PROBLEM_SHAPE, ToolCtx>({
  name: "report_problem",
  description: PROBLEM_HOW,
  shape: PROBLEM_SHAPE,
  scope: "worker",
  morning: true,
  run: async (a, { run, host }) => host.reportProblem(run, a),
});

const job = defineTool({
  name: "job",
  description: "Перед концом хода сообщи итог. done — цель достигнута, more — осталось сделать (inMin — отложить), blocked — нужен человек. В note укажи сделанное, доказательство и следующий шаг.",
  shape: { state: z.enum(["done", "more", "blocked"]), note: z.string().trim().min(1).max(2000), inMin: z.number().positive().max(2880).optional() },
  scope: "worker",
  morning: "Недоступно",
  run: async (a, { run }: ToolCtx) => run.job ? { ok: true, text: run.job.report(a) } : { ok: false, text: "Нет долгой работы" },
});

const WAKE_SHAPE = {
  inMin: z.number().min(RUN_MIN.min).max(RUN_MIN.max).optional().describe(`через сколько минут разбудить, ${RUN_MIN.min}–${RUN_MIN.max}`),
  note: z.string().max(300).optional().describe("что сделать после пробуждения — вернётся тебе в сообщении будильника"),
  cancel: z.boolean().optional().describe("true — снять свой будильник"),
};

/**
 * Будильник исполнителя для себя (Ф4 плана будильников, docs/boundaries/alarms.md): ждать долгое снаружи (сборка в CI,
 * выкладка, генерация, сброс чужой очереди) без хода и без отчёта ведущему. Один на запуск, только через inMin минут.
 */
const wakeMe = defineTool<typeof WAKE_SHAPE, ToolCtx>({
  name: "wake_me",
  description: `Будильник для себя: ядро напишет тебе через inMin минут (${RUN_MIN.min}–${RUN_MIN.max}), и ты продолжишь задачу. Для ожидания снаружи — сборка в CI, выкладка, генерация, очередь, — когда ждать в ходе дорого, а фоновой командой не дождаться. После постановки закончи ход: отчёта ведущему этот ход не даст, ведущий увидит, что ты ждёшь будильника; текст хода уйдёт началом отчёта после пробуждения. Один будильник на запуск: новый заменяет прежний, cancel: true снимает. Сообщение ведущего или владельца раньше срока будит тебя сразу и снимает будильник.`,
  shape: WAKE_SHAPE,
  scope: "worker",
  morning: "В утреннем обходе будильника для себя нет: закончи ход отчётом.",
  run: async ({ inMin, note, cancel }, { run, host }) => {
    if (cancel) return host.alarms.dropRun(run.id, "снял сам исполнитель") ? { ok: true, text: "Будильник снят." } : { ok: false, text: "Взведённого будильника у тебя нет." };
    if (inMin === undefined) return { ok: false, text: "Назови inMin — через сколько минут разбудить — или cancel: true." };
    return host.alarms.setForRun(run.lead, { id: run.id, title: run.title }, { inMin, ...(note ? { note } : {}) });
  },
});

/**
 * Инструменты сервера owner для исполнителя: show_files — каждому, survey — тем, у кого владелец рядом, report_problem — исполнителям ведущего,
 * wake_me — исполнителям ведущего, которых запустил его разговор (утреннему обходу будить некого).
 */
export function workerTools(give: { survey: boolean; problem: boolean; wake?: boolean; job?: boolean }): JarvisTool<Shape, ToolCtx>[] {
  return [showFiles, ...(give.survey ? [survey] : []), ...(give.problem ? [reportProblem] : []), ...(give.job ? [job] : []), ...(give.wake ? [wakeMe] : [])] as JarvisTool<Shape, ToolCtx>[];
}
