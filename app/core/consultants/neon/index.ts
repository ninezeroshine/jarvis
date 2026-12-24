// Консультант Gemini 4 Neon через Antigravity CLI (программа agy) на подписке Google владельца.
// Сама программа — общая с движком исполнителя и лежит в core/antigravity (запуск, описание моделей, остаток
// лимита). Здесь то, что относится к консультанту: agy.ts — поток одноразового вызова, access.ts — что агенту
// можно читать, этот файл — уровни и их таймауты, командная строка, сообщение, разговоры, тексты ошибок.
//
// Сверено живыми пробами 2026-11-22 на agy 1.5.14:
// - уровень мышления — это модель gemini-4-neon-<уровень>; на плане владельца есть low, medium, high и xhigh.
//   xhigh на вопрос в три предложения отвечал 76 секунд (5 тысяч токенов размышления): на прежнем таймауте
//   180 секунд вопрос с контекстом до ответа не доходил, поэтому таймаут у каждого уровня свой;
// - --conversation <id> продолжает разговор из любой рабочей папки; неизвестный идентификатор не ошибка: agy
//   пишет предупреждение и молча начинает новый разговор — это видно по другому идентификатору в ответе;
// - остаток лимита подписки отдаёт служебная команда «agy -p /usage --output-format json»: модель при этом
//   не вызывается, разговор не создаётся. У группы «Gemini Models» два окна: 5 часов и неделя;
// - каждый разговор оставляет в ~/.gemini/antigravity-cli файл conversations/<id>.db, папку brain/<id>
//   и файл presence/<id>.lock.
//
// Черновики правок, фаза 0 — живые пробы 2026-11-22 на agy 1.5.14 (уровень low, выдуманный проект):
// - флаг --json-schema <файл> работает вместе с --input-format/--output-format stream-json и --mode plan: итог несёт
//   structured_output — объект по схеме; модель при этом читала файлы проекта между шагами;
// - одна правка с телом 31 КБ (450 строк) дошла целиком, без обрезки, за 92 секунды;
// - на прямую просьбу записать файл и выполнить команду модель в режиме plan попыталась записать только свой
//   файл плана в папку данных agy — программа отклонила вызов правилом write_file(*); файлы проекта и рабочей
//   папки до и после вызова совпали. Право записи программе для черновика не нужно и не выдаётся.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CATALOG } from "../../antigravity/models.ts";
import { badForEnvRef, envRef, PROGRAM, programEnv, programReady, run, troubleOf, type ProgramDeps, type Raw } from "../../antigravity/program.ts";
import { onUsage, parseGroups, usage } from "../../antigravity/usage.ts";
import { statsText, type Consultant, type ConsultCode, type ConsultEffort, type ConsultFail, type ConsultLimit, type ConsultRequest, type ConsultResult, type ConsultStats, type DraftReply, type DraftRequest } from "../../consult.ts";
import { closedSettings, projectAccess, SETTINGS_FILE, type ProjectAccess } from "./access.ts";
import { conversationOf, doneSteps, doneTools, lastResult, refusedPaths, userLine, type AgyResult } from "./agy.ts";

export interface NeonDeps extends ProgramDeps {
  /** Папка данных agy, где лежат его разговоры. По умолчанию ~/.gemini/antigravity-cli. */
  dataDir?: () => string;
}

const MIN = 60e3;
/** Семья моделей программы, которой задают вопрос. Как из семьи и уровня собирается id модели — в описании моделей программы. */
const FAMILY = "gemini-4-neon";
/** Уровень мышления Neon — отдельная модель agy. Таймаут — сколько ядро ждёт ответ на этом уровне. */
const LEVELS: readonly ConsultEffort[] = [
  { id: "low", title: "Low", timeoutMs: 3 * MIN },
  { id: "medium", title: "Medium", timeoutMs: 4 * MIN },
  { id: "high", title: "High", timeoutMs: 6 * MIN },
  { id: "xhigh", title: "XHigh", timeoutMs: 15 * MIN },
];
const DEFAULT_LEVEL = "high";
const modelOf = (effort: string) => CATALOG.modelId(FAMILY, LEVELS.some((l) => l.id === effort) ? effort : DEFAULT_LEVEL);
/** Идентификатор разговора agy. Только такой попадает в командную строку и в пути на диске. */
const CONVERSATION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Переменная окружения с путём к папке проекта: в командной строке стоит только её имя. */
const PROJECT_VAR = "CONSULT_PROJECT_DIR";
/** Схема ответа с правками: файл рядом с файлом запретов, в командной строке — только его имя. */
const SCHEMA_FILE = "edits.json";
const EDITS_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    edits: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string" },
          action: { type: "string", enum: ["replace", "create", "delete"] },
          find: { type: "string" },
          replace: { type: "string" },
          content: { type: "string" },
        },
        required: ["path", "action"],
      },
    },
  },
  required: ["summary", "edits"],
};
/** Инструменты чтения agy. Любой другой инструмент, выполненный до конца, — и черновик этого вызова выбрасывается. */
const READ_TOOLS = new Set(["read_file", "view_file", "list_dir", "find_by_name", "grep_search"]);
/**
 * Строка в сообщении Neon: каждый ход модели agy — секунды ожидания первого токена, а чтение по файлу за ход
 * множит их на число файлов. Помогает ли строка, видно по замеру вызова (шаги чтения и секунды).
 */
const READ_AT_ONCE = "Нужные файлы читай одним ходом: все вызовы чтения сразу, а не по одному файлу за шаг.";

/** Замер вызова: токены итога программы и число шагов с инструментами. В журнал ядра — те же числа, без вопроса и ответа. */
function measure(kind: "вопрос" | "правки", res: AgyResult, out: string, seconds: number): ConsultStats {
  const stats: ConsultStats = { steps: doneSteps(out).length };
  if (res.usage?.input !== undefined) stats.inputTokens = res.usage.input;
  if (res.usage?.cacheRead !== undefined) stats.cachedTokens = res.usage.cacheRead;
  console.log("[consult:neon]", kind, statsText(stats, seconds));
  return stats;
}

/**
 * Командная строка из констант и одного проверенного идентификатора разговора. Вопрос и контекст в неё не
 * попадают никогда — они уходят в stdin; путь к проекту подставляет командный процессор из окружения.
 * «Последний разговор» (--continue) и снятие запросов разрешений не используются; режим всегда plan — и для
 * правок тоже: schema добавляет только схему ответа. Новый аргумент — только с проверкой в core/check.ts.
 */
function commandLine(r: Pick<ConsultRequest, "effort" | "timeoutMs" | "conversation" | "project">, schema = false): string {
  // agy останавливает ход сам чуть раньше, чем ядро снимет процесс: так приходит его собственный ответ об отмене
  const own = Math.max(30, Math.round(r.timeoutMs / 1000) - 15);
  return [
    PROGRAM, "--input-format", "stream-json", "--output-format", "stream-json", "--model", modelOf(r.effort), "--mode", "plan", "--sandbox",
    "--settings", SETTINGS_FILE, ...(schema ? ["--json-schema", SCHEMA_FILE] : []), "--print-timeout", `${own}s`,
    ...(r.conversation ? ["--conversation", r.conversation] : []),
    ...(r.project ? ["--add-dir", envRef(PROJECT_VAR)] : []),
  ].join(" ");
}

function message(r: ConsultRequest, access: ProjectAccess | null): string {
  const role = r.conversation ? "Продолжение разговора: другой ИИ-агент уточняет или возражает." : "Ты консультант: другой ИИ-агент просит второе мнение.";
  let rules = "Инструменты не вызывай: файлов, команд и сети у тебя нет, всё нужное есть в этом сообщении. Если данных не хватает, скажи, каких именно.";
  let files = "";
  if (r.project && access) {
    rules =
      `Тебе открыта на чтение копия папки проекта «${r.project.name}»: ${r.project.dir}. Читай файлы только из неё, инструментом чтения файла, по полному пути. ` +
      "Команды, запись, сеть, файлы секретов, служебные и сборочные папки закрыты. Попытка прочитать что-то вне этой папки обрывает ответ целиком — не делай этого. " +
      `${READ_AT_ONCE} План работ не составляй: прочитай нужное и ответь на вопрос. Если данных не хватает, скажи, каких именно.`;
    const more = access.more ? `\n… и ещё ${access.more} файлов: спроси путь, если нужного нет в списке.` : "";
    files = `\n\n# Файлы проекта (пути от ${r.project.dir})\n\n${access.map.join("\n") || "(читаемых файлов нет)"}${more}`;
  }
  return `${role} Отвечай сразу текстом, по существу, на языке вопроса. ${rules}\n\n# Вопрос\n\n${r.question}${r.context.trim() ? `\n\n# Контекст\n\n${r.context}` : ""}${files}`;
}

/** Сообщение с задачей на правки: модель читает копию проекта и возвращает список правок по схеме, файлов не меняет. */
function draftMessage(r: DraftRequest, access: ProjectAccess): string {
  const role = r.conversation ? "Продолжение разговора: другой ИИ-агент просит поправить или дополнить правки." : "Ты готовишь правки в проекте по задаче другого ИИ-агента.";
  const rules =
    `Тебе открыта на чтение копия папки проекта «${r.project.name}»: ${r.project.dir}. Читай файлы только из неё, инструментом чтения файла, по полному пути; перед правкой файла прочитай его. ` +
    `Запись, команды и сеть закрыты: файлы ты не меняешь, а возвращаешь список правок данными. План работ не составляй и файл плана не пиши. Попытка прочитать что-то вне этой папки обрывает ответ целиком. ${READ_AT_ONCE} ` +
    "Каждая правка: path — путь от корня проекта через «/», action — replace, create или delete. " +
    "Для replace: find — точный фрагмент текста файла, который встречается в нём ровно один раз (возьми соседние строки, если короткий фрагмент повторяется), replace — чем его заменить. Несколько мест одного файла — несколько правок. " +
    "Для create: content — весь текст нового файла. Для delete остальные поля не нужны. Файлы секретов, .git и служебные папки не трогай. " +
    "summary — две-три фразы на языке задачи: что меняется и зачем, что стоит проверить. Если задачу по этим файлам выполнить нельзя, верни пустой список edits и объясни в summary, чего не хватает.";
  const more = access.more ? `\n… и ещё ${access.more} файлов: нужный путь можно прочитать и без списка.` : "";
  return `${role} ${rules}\n\n# Задача\n\n${r.task}${r.context.trim() ? `\n\n# Контекст\n\n${r.context}` : ""}\n\n# Файлы проекта (пути от ${r.project.dir})\n\n${access.map.join("\n") || "(читаемых файлов нет)"}${more}`;
}

type Fail = (code: ConsultCode, error: string) => ConsultFail;

/**
 * Что произошло, словами. Разбор общий для вопроса и для правок: good решает, годится ли удачный итог программы, —
 * возвращает ответ, отказ или null («ответа нет»), и тогда идут общие ветки про отклонённое действие и пустой ответ.
 * Тексты отказа по входу, региону и лимиту на живой ошибке не сверены: рядом всегда идёт ответ самой программы.
 */
function answer<T>(raw: Raw, r: Pick<ConsultRequest, "effort" | "timeoutMs" | "project">, good: (res: AgyResult, conversation: { conversation?: string }, fail: Fail) => T | ConsultFail | null): T | ConsultFail {
  const found = conversationOf(raw.out);
  const conversation = CONVERSATION.test(found) ? { conversation: found } : {};
  const fail: Fail = (code, error) => {
    // В журнал — класс сбоя и код выхода, без текста вопроса и ответа
    console.error("[consult:neon]", code, "выход", raw.code);
    return { ok: false, code, error, ...conversation };
  };
  const tail = (s: string) => {
    const t = s.replace(/\s+/g, " ").trim().slice(0, 240);
    return t ? ` Ответ программы: ${t}` : "";
  };
  const model = LEVELS.some((l) => l.id === r.effort) ? modelOf(r.effort) : "";
  const lower = LEVELS[LEVELS.findIndex((l) => l.id === r.effort) - 1]?.id;
  const slow = `Сократи контекст${lower ? ` или возьми уровень ниже (effort: ${lower})` : ""} и спроси ещё раз.`;
  if (raw.timedOut) return fail("timeout", `Neon не ответил за ${Math.round(r.timeoutMs / 1000)} секунд на уровне ${r.effort}, вызов снят. ${slow}`);
  const res = lastResult(raw.out);
  if (!res) {
    const known = troubleOf(raw.err);
    return known ? fail(known.code, `${known.text}${tail(raw.err)}`) : fail("failed", `Программа ${PROGRAM} не дошла до ответа (код выхода ${raw.code ?? "нет"}).${tail(raw.err)}`);
  }
  if (res.status === "SUCCESS") {
    const done = good(res, conversation, fail);
    if (done) return done;
  }
  if (res.status === "SUCCESS" && res.denied.length) {
    const paths = refusedPaths(raw.out).slice(0, 3).join(", ");
    return fail("denied", r.project
      ? `Neon потянулся к закрытому${paths ? ` (${paths})` : ""}, и программа оборвала ответ: читать можно только открытые файлы папки проекта «${r.project.name}». Спроси ещё раз и назови в вопросе, какие файлы смотреть.`
      : `Neon вместо ответа попытался вызвать инструмент (${res.denied.join(", ")}), а он запрещён. Положи всё нужное в context и попроси ответить текстом — или дай проект на чтение параметром project.`);
  }
  if (res.status === "SUCCESS") return fail("empty", "Neon вернул пустой ответ. Переформулируй вопрос и спроси ещё раз.");
  const said = `${res.error}\n${raw.err}`;
  const trouble = troubleOf(said);
  if (trouble?.code === "auth") return fail("auth", `${trouble.text}${tail(res.error)}`);
  if (/invalid model selection|not recognized as a known model/i.test(said))
    return fail("model", `Модель ${model} этому аккаунту недоступна. Владельцу: проверить список командой «${PROGRAM} models» и подписку (Neon входит не во все планы).${tail(res.error)}`);
  if (/quota|rate.?limit|resource.?exhausted|too many requests|limit (?:reached|exceeded)|\b429\b/i.test(said))
    return fail("limit", `Google отказал по лимиту подписки: исчерпано пятичасовое или недельное окно, или запросы идут слишком часто. Сегодня без Neon; когда окно обновится, видно в настройках панели.${tail(res.error)}`);
  if (trouble) return fail(trouble.code, `${trouble.text}${tail(res.error)}`);
  if (/timeout|timed out|deadline/i.test(`${res.status} ${res.error}`)) return fail("timeout", `Neon не уложился в отведённое время на уровне ${r.effort}. ${slow}${tail(res.error)}`);
  return fail("failed", `Neon не ответил: статус ${res.status || "неизвестен"}.${tail(res.error || raw.err)}`);
}

const WINDOW: Record<string, string> = { "5h": "5 часов", weekly: "неделя" };

/** Окна лимита группы моделей, в которую входит Neon. Незнакомый ответ — null: остаток не выдумывается. */
export function parseUsage(stdout: string): ConsultLimit[] | null {
  return neonLimits(parseGroups(stdout));
}

function neonLimits(groups: ReturnType<typeof parseGroups>): ConsultLimit[] | null {
  const mine = groups?.find((g) => /\bNeon\b/.test(g.description));
  const out = (mine?.windows ?? []).map((w) => ({ window: WINDOW[w.id] ?? w.id, remainingPct: w.remainingPct, resetsAt: w.resetsAt }));
  return out.length ? out : null;
}

function tempDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-consult-"));
}
function drop(dir: string) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
  } catch {
    // папку ещё держит снятый процесс: в ней только файл запретов, система уберёт её с временными
  }
}

export function neon(d: NeonDeps = {}): Consultant {
  const env = () => programEnv(d);
  const dataDir = () => d.dataDir?.() ?? path.join(env().USERPROFILE || os.homedir(), ".gemini", "antigravity-cli");
  return {
    id: "neon",
    title: "Gemini 4 Neon",
    about: "старшая модель Google, другая семья моделей: спорит с твоим решением с другой стороны.",
    sendsTo: "Google",
    efforts: { levels: LEVELS.map(({ id, title, timeoutMs }) => ({ id, title, timeoutMs })), default: DEFAULT_LEVEL },
    readsProject: true,
    conversations: {
      /** Следы разговора на диске: только по идентификатору вида agy, поэтому путь не выйдет из папки данных программы. */
      forget(id: string) {
        if (!CONVERSATION.test(id)) return;
        const root = dataDir();
        for (const f of [`${id}.db`, `${id}.db-wal`, `${id}.db-shm`, `${id}.db-journal`]) fs.rmSync(path.join(root, "conversations", f), { force: true });
        fs.rmSync(path.join(root, "presence", `${id}.lock`), { force: true });
        fs.rmSync(path.join(root, "brain", id), { recursive: true, force: true });
      },
    },
    async available() {
      return programReady(d);
    },
    async limits() {
      return neonLimits(await usage(d));
    },
    /** Ответ той же команды, который получил движок Antigravity, — тот же остаток подписки. */
    watchLimits(fn) {
      onUsage(d, (groups) => {
        const list = neonLimits(groups);
        if (list) fn(list);
      });
    },
    async ask(r: ConsultRequest): Promise<ConsultResult> {
      const got = await launch(r, false, (access) => message(r, access));
      if ("ok" in got) return got;
      return answer<ConsultResult>(got.raw, r, (res, conversation) => (res.response.trim() ? { ok: true, text: res.response, seconds: got.seconds, ...conversation, stats: measure("вопрос", res, got.raw.out, got.seconds) } : null));
    },
    /**
     * Правки: тот же запуск, что у вопроса с проектом, — режим plan, запрет записи, команд, сети и MCP — плюс схема
     * ответа. Права записи у программы не появляется: правки приходят данными, а проверяет и прикладывает их ядро.
     */
    async draft(r: DraftRequest): Promise<DraftReply> {
      const got = await launch(r, true, (access) => draftMessage(r, access!));
      if ("ok" in got) return got;
      return answer<DraftReply>(got.raw, r, (res, conversation, fail) => {
        // Растяжка: запреты agy — обещание программы. Дошёл до конца инструмент не из чтения — правкам этого вызова веры нет
        const extra = doneTools(got.raw.out).filter((name) => !READ_TOOLS.has(name));
        if (extra.length)
          return fail("denied", `Neon выполнил инструмент, которого нет в списке чтения (${extra.slice(0, 3).join(", ")}): черновик выброшен. Если это запись или команда — запреты программы не сработали, владельцу стоит проверить папку проекта и настройки ${PROGRAM}; если это чтение под новым именем — имя надо добавить в список в core/consultants/neon/index.ts.`);
        const out = res.structured as { summary?: unknown; edits?: unknown } | null | undefined;
        if (!out || typeof out !== "object" || !Array.isArray(out.edits)) return null;
        const summary = typeof out.summary === "string" ? out.summary : "";
        if (!out.edits.length) return fail("empty", `Neon правок не предложил.${summary ? ` Его слова: ${summary.replace(/\s+/g, " ").slice(0, 600)}` : ""}`);
        return { ok: true, summary, edits: out.edits, seconds: got.seconds, ...conversation, stats: measure("правки", res, got.raw.out, got.seconds) };
      });
    },
  };

  /** Общий запуск вопроса и правок: проверки входа, запреты чтения, временная рабочая папка, сам вызов. */
  async function launch(r: Pick<ConsultRequest, "effort" | "timeoutMs" | "conversation" | "project">, schema: boolean, text: (access: ProjectAccess | null) => string): Promise<ConsultFail | { raw: Raw; seconds: number }> {
    const refuse = (code: ConsultCode, error: string): ConsultFail => ({ ok: false, code, error });
    if (r.conversation && !CONVERSATION.test(r.conversation)) return refuse("conversation", "Идентификатор разговора не похож на идентификатор Neon: продолжать нечего.");
    const e = env();
    let access: ProjectAccess | null = null;
    if (r.project) {
      // Путь подставляет командный процессор внутрь кавычек: знак % он раскрыл бы как переменную, кавычка закрыла бы аргумент
      if (badForEnvRef(r.project.dir)) return refuse("project", `В пути к папке проекта «${r.project.name}» есть знак % или кавычка: такую папку программе не передать. Положи нужный код в context.`);
      const built = projectAccess(r.project, e);
      if ("problem" in built) return refuse("project", built.problem);
      access = built;
      e[PROJECT_VAR] = path.resolve(r.project.dir);
    }
    // Пустая временная папка — рабочая для agy: файлов проектов в ней нет, после вызова она удаляется
    const cwd = tempDir();
    const started = Date.now();
    try {
      fs.writeFileSync(path.join(cwd, SETTINGS_FILE), JSON.stringify(access?.settings ?? closedSettings()));
      if (schema) fs.writeFileSync(path.join(cwd, SCHEMA_FILE), JSON.stringify(EDITS_SCHEMA));
      const raw = await run(d, commandLine(r, schema), cwd, e, userLine(text(access)), r.timeoutMs);
      return { raw, seconds: Math.round((Date.now() - started) / 100) / 10 };
    } finally {
      drop(cwd);
    }
  }
}
