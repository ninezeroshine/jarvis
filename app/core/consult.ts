// Консультанты: внешние модели, которым Джарвис задаёт вопрос и получает текст — второе мнение модели другой
// семьи на развилке, приёмке и трудном баге. Здесь контракт и всё общее вокруг него: выключатель владельца,
// отказ в утреннем обходе и при закрытом хранилище, маскировка каждого сообщения до отправки, лимиты входа,
// таймаут по уровню мышления, счётчик вызовов за день и необязательный потолок, учёт своих разговоров и их
// уборка, проверка папки проекта и её одноразовая копия без секретов (core/snapshot.ts): консультант читает
// копию, а не живую папку. Сами консультанты лежат в core/consultants/, список — в
// core/consultants/index.ts. Этот файл про конкретного консультанта ничего не знает: что тот умеет сверх
// «вопрос → текст», он объявляет необязательными способностями контракта.
import fs from "node:fs";
import path from "node:path";
import { buildDraft, DRAFT, type DraftFile } from "./drafts.ts";
import { cliEnv } from "./env.ts";
import { writeAtomic } from "./files.ts";
import { fail } from "./errors.ts";
import { projectDirProblem } from "./folders.ts";
import { maskVault, redact } from "./redact.ts";
import { localDate, type ConsultantPrefs } from "./schedule.ts";
import { snapshot } from "./snapshot.ts";

/** Уровень мышления консультанта. Свой таймаут у каждого: глубокий уровень думает минутами. */
export interface ConsultEffort {
  id: string;
  title: string;
  timeoutMs: number;
}

/** Остаток лимита подписки, как его отдаёт сам сервис. */
export interface ConsultLimit {
  /** Окно лимита словами: «5 часов», «неделя». */
  window: string;
  remainingPct: number;
  resetsAt: number | null;
}

/**
 * Папка проекта для консультанта. Снаружи общего слоя dir — настоящая папка (путь проверен: это папка
 * проекта). Консультанту в запросе приходит dir одноразовой копии без секретов: живой папки он не видит.
 */
export interface ConsultProject {
  name: string;
  dir: string;
}

/**
 * Код отказа. Первые три строки — отказы общего слоя до обращения к консультанту, четвёртая — то, что вернул он сам,
 * пятая — правки консультанта не легли на копию проекта. Текст в error написан для Джарвиса и владельца: что
 * случилось и что с этим делать.
 */
export type ConsultCode =
  | "off" | "morning" | "vault" | "too-long" | "busy" | "daily-cap"
  | "effort" | "conversation" | "project"
  | "no-drafts"
  | "unavailable" | "auth" | "region" | "model" | "limit" | "timeout" | "empty" | "denied" | "failed"
  | "edits";

/**
 * Отказ. conversation — идентификатор разговора у консультанта, который умеет продолжать: при отказе он тоже нужен —
 * разговор на диске уже создан, и без идентификатора ядро его потом не уберёт.
 */
export interface ConsultFail {
  ok: false;
  code: ConsultCode;
  error: string;
  conversation?: string;
}

/**
 * Замер вызова — только числа, без текста вопроса и ответа: токены на входе (сколько из них пришло из кэша) и шаги
 * с инструментами, то есть чтение файлов проекта. Чего консультант не сообщил, того в замере нет: нулём не подменяется.
 */
export interface ConsultStats {
  inputTokens?: number;
  cachedTokens?: number;
  steps?: number;
}

/** Замер одной строкой для ответа инструмента, заметки в ленте и журнала ядра. Пустая строка — мерить было нечем. */
export function statsText(s: ConsultStats | undefined, seconds: number): string {
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;
  if (!s || (!num(s.steps) && !num(s.inputTokens))) return "";
  const parts = [
    num(s.steps) ? `шагов чтения ${s.steps}` : "",
    num(s.inputTokens) ? `токенов на входе ${s.inputTokens}${num(s.cachedTokens) ? ` (из кэша ${s.cachedTokens})` : ""}` : "",
    `секунд ${seconds}`,
  ];
  return parts.filter(Boolean).join(", ");
}

export type ConsultResult = { ok: true; text: string; seconds: number; conversation?: string; stats?: ConsultStats } | ConsultFail;

export interface ConsultRequest {
  /** Вопрос и контекст приходят уже без значений хранилища ключей. */
  question: string;
  context: string;
  /** id уровня из efforts консультанта; пустая строка, если уровней у него нет. */
  effort: string;
  /** Сколько ждать ответа. Консультант сам останавливает то, что запустил. */
  timeoutMs: number;
  /** Продолжить этот разговор. Общий слой передаёт только идентификатор, который раньше вернул сам консультант. */
  conversation?: string;
  /** Дать на чтение эту папку — одноразовую копию проекта без секретов. Приходит только консультанту с readsProject. */
  project?: ConsultProject;
}

/** Запрос на правки: задача вместо вопроса, копия проекта обязательна. */
export interface DraftRequest extends Omit<ConsultRequest, "question" | "project"> {
  task: string;
  project: ConsultProject;
}

/**
 * Ответ на запрос правок: что и зачем меняется и сам список правок. edits — данные от модели как есть:
 * пути и содержимое проверяет и прикладывает к копии общий слой (core/drafts.ts), консультант файлов не касается.
 */
export type DraftReply = { ok: true; summary: string; edits: unknown; seconds: number; conversation?: string; stats?: ConsultStats } | ConsultFail;

/** Черновик после проверки общим слоем: для каждого затронутого файла текст «до» и «после». */
export type DraftResult = { ok: true; summary: string; files: DraftFile[]; seconds: number; conversation?: string } | ConsultFail;

/**
 * Контракт консультанта. Обязательное — «вопрос и контекст → текст». Остальное — необязательные способности:
 * общий слой, инструмент Джарвиса и панель смотрят на них, а не на id консультанта.
 */
export interface Consultant {
  /** Значение параметра consultant у инструмента Джарвиса и ключ настроек. */
  id: string;
  /** Название для владельца и ленты. */
  title: string;
  /** Одна фраза для Джарвиса: что это за модель и когда её звать. */
  about: string;
  /** Кому уходят вопрос и контекст — словом для подписи выключателя и заметки в ленте. */
  sendsTo: string;
  /** Уровни мышления от лёгкого к глубокому и тот, что берётся, пока владелец не выбрал свой. */
  efforts?: { levels: readonly ConsultEffort[]; default: string };
  /** Умеет продолжать разговор: ask возвращает идентификатор и принимает его обратно. forget убирает следы разговора с диска. */
  conversations?: { forget(id: string): void };
  /**
   * Умеет читать папку проекта, переданную в запросе, — одноразовую копию без секретов, которую собрал общий слой.
   * Запрет на всё вне этой папки — его забота.
   */
  readsProject?: boolean;
  /**
   * Умеет предлагать правки: читает ту же копию проекта и возвращает список правок данными. Права записи
   * у консультанта при этом не появляется: файлы копии и проекта он не меняет. Нет метода — правок не предлагает.
   */
  draft?(request: DraftRequest): Promise<DraftReply>;
  /** Остаток лимита подписки; null — сервис его сейчас не отдал. Нет метода — консультант лимит не показывает. */
  limits?(): Promise<ConsultLimit[] | null>;
  /** Остаток той же подписки, прочитанный по чужому запросу (исполнитель той же программы): тот же замер, что свой. */
  watchLimits?(fn: (list: ConsultLimit[]) => void): void;
  /** Готов ли к вызову. Зовётся перед каждым вопросом, а не при старте ядра. */
  available(): Promise<{ ok: true } | { ok: false; error: string }>;
  ask(request: ConsultRequest): Promise<ConsultResult>;
}

export const CONSULT = {
  /** Знаков в вопросе и в контексте. */
  question: 4000,
  context: 60_000,
  /** Знаков ответа, которые доходят до Джарвиса; длиннее — обрезка с пометкой. */
  reply: 20_000,
  /** Таймаут консультанта без уровней мышления. */
  timeoutMs: 180e3,
  /** С чтением проекта консультант делает несколько ходов: времени вдвое больше. */
  projectFactor: 2,
  /** Разговор живёт сутки после последнего вопроса, потом ядро убирает его с диска. */
  conversationTtlMs: 24 * 3600e3,
  /** Сколько своих разговоров ядро помнит; сверх этого уходят самые давние. */
  conversations: 40,
  /** Копия проекта старше этого — остаток оборванного вызова: самый долгий вызов идёт полчаса. */
  copyTtlMs: 2 * 3600e3,
  /** Сколько ответ ждёт свежий остаток лимита; не успел — уходит с прошлым. */
  limitsWaitMs: 6000,
} as const;

export interface Outcome<R> {
  title: string;
  sendsTo: string;
  /** Вопрос или задача в том виде, в каком они ушли консультанту (после маскировки); пусто, если не ушли. */
  asked: string;
  result: R;
  /** С каким уровнем мышления ушёл вопрос; пусто — не ушёл или уровней нет. */
  effort: string;
  /** Имя проекта, который консультант мог читать. */
  project: string | null;
  /** Вопрос продолжал прошлый разговор. */
  continued: boolean;
  /** Прошлого разговора у консультанта не оказалось: он начал новый и прежних сообщений не помнит. */
  restarted: boolean;
  usedToday: number;
  dailyCap: number | null;
  limits: ConsultLimit[] | null;
}
export type ConsultOutcome = Outcome<ConsultResult>;
export type DraftOutcome = Outcome<DraftResult>;

export interface ConsultantInfo {
  id: string;
  title: string;
  sendsTo: string;
  enabled: boolean;
  usedToday: number;
  /** Потолок вызовов в день, который поставил владелец; null — потолка нет. */
  dailyCap: number | null;
  efforts: { id: string; title: string }[];
  /** Уровень, с которым уйдёт вопрос, если Джарвис не назвал свой. */
  effort: string;
  continues: boolean;
  readsProject: boolean;
  /** Умеет ли консультант предлагать правки и включил ли это владелец. */
  drafts: boolean;
  draftsOn: boolean;
  /** Сколько разговоров ядро сейчас помнит и хранит на диске. */
  conversations: number;
  /** Показывает ли консультант остаток лимита вообще. */
  seesLimits: boolean;
  limits: ConsultLimit[] | null;
  limitsAt: number | null;
}

export interface ConsultantsDeps {
  list: readonly Consultant[];
  /** Настройки владельца: id → включён ли, уровень, потолок. Нет записи — выключен. Меняет их только владелец в панели. */
  prefs: () => Record<string, ConsultantPrefs> | undefined;
  /** Почему хранилище ключей сейчас не даёт значений для маскировки; null — всё на месте. */
  vaultProblem: () => string | null;
  /** Файл в папке данных ядра: счётчик вызовов за день и свои разговоры (идентификатор, время, проект). Вопросов и ответов в нём нет. */
  file: string;
  /**
   * Где ядро собирает одноразовые копии проектов: <copies>/<консультант>/<папка проекта>. Путь у копии одного
   * проекта всегда один и тот же — продолжение разговора читает те же пути, что и первый вопрос. Копия
   * собирается перед вызовом и удаляется после него.
   */
  copies: string;
  /** Окружение для git при сборке копии; по умолчанию — то же, что у программ консультантов. */
  env?: () => Record<string, string>;
  /** Счётчик или остаток лимита изменился: панель перечитывает настройки. */
  onChange?: () => void;
  now?: () => Date;
}

/** Свой разговор: кто его вёл, когда создан и когда был последний вопрос, какой проект читался. */
interface Conversation {
  consultant: string;
  created: number;
  used: number;
  project?: ConsultProject;
}

interface State {
  day: string;
  calls: Record<string, number>;
  conversations: Record<string, Conversation>;
}

/** Идентификатор разговора в общем слое — только простые знаки: он попадает в файл учёта и в ответ инструмента. */
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{5,79}$/;

export function limitsText(limits: ConsultLimit[] | null): string {
  return (limits ?? []).map((l) => `${l.window} — осталось ${l.remainingPct}%`).join(", ");
}

export class Consultants {
  private readonly d: ConsultantsDeps;
  private busy = new Set<string>();
  private state: State | null = null;
  private limits = new Map<string, { at: number; list: ConsultLimit[] | null }>();

  constructor(deps: ConsultantsDeps) {
    this.d = deps;
    // Остаток, прочитанный по чужому запросу, — только у включённого консультанта: выключенного ядро не трогает
    for (const c of deps.list)
      c.watchLimits?.((list) => {
        if (this.prefs(c.id).on !== true || !list.length) return;
        this.limits.set(c.id, { at: this.now(), list });
        this.d.onChange?.();
      });
  }

  has(id: string): boolean {
    return this.d.list.some((c) => c.id === id);
  }

  /** Есть ли у консультанта такой уровень мышления — для проверки настройки владельца. */
  hasEffort(id: string, effort: string): boolean {
    return !!this.d.list.find((c) => c.id === id)?.efforts?.levels.some((l) => l.id === effort);
  }

  private prefs(id: string): ConsultantPrefs {
    return this.d.prefs()?.[id] ?? {};
  }

  private now(): number {
    return (this.d.now?.() ?? new Date()).getTime();
  }

  /** Уровень, с которым уйдёт вопрос без параметра effort: выбор владельца, пока он есть у консультанта, иначе уровень самого консультанта. */
  private defaultEffort(c: Consultant): ConsultEffort | null {
    if (!c.efforts) return null;
    const pick = (id: string | undefined) => c.efforts!.levels.find((l) => l.id === id);
    return pick(this.prefs(c.id).effort) ?? pick(c.efforts.default) ?? c.efforts.levels[0] ?? null;
  }

  /** Описание инструмента Джарвиса: собирается из списка, поэтому новый консультант и его способности появляются в нём сами. */
  toolNote(): string {
    const minutes = (ms: number) => Math.max(1, Math.round(ms / 60e3));
    const who = this.d.list
      .map((c) => {
        const can: string[] = [];
        if (c.efforts) can.push(`Уровни effort: ${c.efforts.levels.map((l) => l.id).join(", ")} — чем выше, тем глубже и дольше (${c.efforts.levels.at(-1)!.id} — до ${minutes(c.efforts.levels.at(-1)!.timeoutMs)} минут ожидания).`);
        if (c.conversations) can.push("Продолжает разговор (conversation).");
        if (c.readsProject) can.push("Читает папку проекта (project).");
        return `${c.id} — ${c.title}: ${c.about} Вопрос уходит в ${c.sendsTo}. ${can.join(" ")}`.trim();
      })
      .join(" ");
    return (
      `Спросить внешнюю модель-консультанта: вопрос и контекст → текст ответа. Это второе мнение модели другой семьи, а не указание. ` +
      `Зови на архитектурной развилке, перед сдачей крупной работы и на баге, который пережил два исправления; на рутине не зови. ` +
      `Консультанты (параметр consultant): ${who || "пока ни одного."} Отвечает только тот, кого владелец включил в настройках панели: сам ты его не включаешь. ` +
      `Вопрос и контекст уходят наружу: клади только нужное для ответа, без ключей и личных данных. ` +
      `question — сам вопрос (до ${CONSULT.question} знаков). context — код, логи, варианты решения (до ${CONSULT.context} знаков): этого разговора консультант не видит, а файлы — только с параметром project. ` +
      `Если знаешь, какие файлы важны для ответа, положи их текст в context, даже когда даёшь проект: каждый файл, который консультант читает сам, — его отдельный шаг и секунды ожидания. Сколько шагов чтения и токенов ушло на вызов, говорит строка «Замер» в ответе. ` +
      `effort — уровень мышления из списка консультанта; без параметра берётся уровень, который выбрал владелец. ` +
      `conversation — идентификатор из прошлого ответа этого инструмента: консультант помнит тот разговор, и новый вопрос его продолжает (уточнение, возражение, следующий шаг). Разговор хранится сутки после последнего вопроса; идентификатор не от этого инструмента — отказ. ` +
      `project — имя проекта: консультант сам читает файлы одноразовой копии этой папки (только чтение; .env, ключей, учётных данных, .git, сборочных папок и закрытого .gitignore в копии нет). Прочитанное им уходит наружу без маскировки, поэтому давай проект, когда без чтения кода не ответить, а для короткого вопроса клади нужное в context. С проектом ответ идёт дольше.`
    );
  }

  /** Консультанты, которые умеют предлагать правки. */
  private drafters(): Consultant[] {
    return this.d.list.filter((c) => c.draft);
  }

  /** Описание инструмента draft: в нём только те, кто объявил способность предлагать правки. */
  draftNote(): string {
    const who = this.drafters().map((c) => `${c.id} — ${c.title}${c.efforts ? ` (effort: ${c.efforts.levels.map((l) => l.id).join(", ")})` : ""}`).join("; ");
    return (
      `Попросить консультанта подготовить черновик правок в проекте: он читает одноразовую копию папки проекта без секретов и возвращает список правок, а ядро проверяет пути и собирает из них патч. ` +
      `Файлы проекта при этом не меняются: в проект черновик записывает только владелец кликом по карточке в ленте — у тебя инструмента применения нет, и обходить карточку пересказом патча исполнителю не нужно. ` +
      `Умеют (параметр consultant): ${who ? `${who}.` : "пока никто."} Работает, когда владелец включил у консультанта «Черновики правок» в настройках панели. ` +
      `project — имя проекта (обязательно). task — что изменить и зачем, с именами файлов, если знаешь (до ${CONSULT.question} знаков). context — то, чего в файлах проекта нет: логи, решение, ограничения (до ${CONSULT.context} знаков). ` +
      `effort — уровень мышления консультанта. conversation — идентификатор из прошлого ответа draft или consult: консультант помнит разговор — так исправляют черновик, который не лёг. ` +
      `Вызов возвращается сразу: черновик готовится несколько минут, итог придёт тебе отдельным сообщением вместе с патчем — прочитай его и скажи владельцу, стоит ли применять. Код консультант не запускал и не проверял.`
    );
  }

  /** Умеет ли консультант предлагать правки — для проверки настройки владельца. */
  canDraft(id: string): boolean {
    return !!this.d.list.find((c) => c.id === id)?.draft;
  }

  /** Список для панели: по нему рисуются выключатели, уровни, счётчик и остаток лимита. */
  status(): ConsultantInfo[] {
    const s = this.load();
    return this.d.list.map((c) => {
      const p = this.prefs(c.id);
      const lim = this.limits.get(c.id);
      return {
        id: c.id, title: c.title, sendsTo: c.sendsTo, enabled: p.on === true, usedToday: this.usedToday(c.id), dailyCap: p.dailyCap ?? null,
        efforts: (c.efforts?.levels ?? []).map((l) => ({ id: l.id, title: l.title })), effort: this.defaultEffort(c)?.id ?? "",
        continues: !!c.conversations, readsProject: c.readsProject === true, drafts: !!c.draft, draftsOn: !!c.draft && p.drafts === true,
        conversations: Object.values(s.conversations).filter((v) => v.consultant === c.id).length,
        seesLimits: !!c.limits, limits: lim?.list ?? null, limitsAt: lim?.at ?? null,
      };
    });
  }

  // ---------- учёт: счётчик за день и свои разговоры ----------

  private load(): State {
    const day = localDate(this.d.now?.());
    if (!this.state) {
      this.state = { day, calls: {}, conversations: {} };
      try {
        const saved = JSON.parse(fs.readFileSync(this.d.file, "utf8")) as { day?: unknown; calls?: unknown; conversations?: unknown };
        if (saved.day === day && saved.calls && typeof saved.calls === "object")
          for (const [id, n] of Object.entries(saved.calls)) if (typeof n === "number" && Number.isInteger(n) && n > 0) this.state.calls[id] = n;
        if (saved.conversations && typeof saved.conversations === "object")
          for (const [id, raw] of Object.entries(saved.conversations)) {
            const v = raw as Partial<Conversation> | null;
            if (!CONVERSATION_ID.test(id) || !v || typeof v.consultant !== "string" || typeof v.created !== "number" || typeof v.used !== "number") continue;
            const project = v.project && typeof v.project.name === "string" && typeof v.project.dir === "string" ? { name: v.project.name, dir: v.project.dir } : undefined;
            this.state.conversations[id] = { consultant: v.consultant, created: v.created, used: v.used, ...(project ? { project } : {}) };
          }
      } catch {
        // файла ещё нет или он испорчен: день начинается с нуля, разговоров нет
      }
    }
    if (this.state.day !== day) Object.assign(this.state, { day, calls: {} });
    return this.state;
  }

  private save() {
    try {
      writeAtomic(this.d.file, JSON.stringify(this.load()));
    } catch (e) {
      // учёт останется в памяти до перезапуска ядра
      console.error("[consult] учёт не записан:", (e as Error).name);
    }
  }

  private usedToday(id: string): number {
    return this.load().calls[id] ?? 0;
  }

  /** Убрать разговор из учёта и его следы с диска. Только то, что создал этот инструмент: чужих идентификаторов в учёте нет. */
  private forget(id: string) {
    const s = this.load();
    const conv = s.conversations[id];
    if (!conv) return;
    delete s.conversations[id];
    try {
      this.d.list.find((c) => c.id === conv.consultant)?.conversations?.forget(id);
    } catch (e) {
      console.error("[consult] разговор не убран:", (e as Error).name);
    }
  }

  /**
   * Уборка своих разговоров: старше суток после последнего вопроса и сверх предела — прочь из учёта и с диска.
   * Зовётся при старте ядра, раз в час и перед каждым вопросом. Заодно уходят копии проектов, оставшиеся
   * от оборванного вызова, — те, что старше самого долгого вызова.
   */
  sweep() {
    const s = this.load();
    const now = this.now();
    const before = Object.keys(s.conversations).length;
    for (const [id, v] of Object.entries(s.conversations)) if (now - v.used > CONSULT.conversationTtlMs) this.forget(id);
    const rest = Object.entries(s.conversations).sort((a, b) => b[1].used - a[1].used);
    for (const [id] of rest.slice(CONSULT.conversations)) this.forget(id);
    if (Object.keys(s.conversations).length !== before) this.save();
    // Только старые копии: свежая может принадлежать вызову другого ядра (стенд рядом с рабочим), её трогать нельзя
    for (const c of this.d.list) {
      if (this.busy.has(c.id)) continue;
      const root = path.join(this.d.copies, c.id);
      try {
        for (const name of fs.readdirSync(root)) if (now - fs.statSync(path.join(root, name)).mtimeMs > CONSULT.copyTtlMs) fs.rmSync(path.join(root, name), { recursive: true, force: true });
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ENOENT") console.error("[consult] копия проекта не убрана:", (e as Error).name);
      }
    }
  }

  // ---------- остаток лимита ----------

  private async readLimits(c: Consultant): Promise<ConsultLimit[] | null> {
    if (!c.limits) return null;
    let list: ConsultLimit[] | null = null;
    try {
      list = await c.limits();
    } catch (e) {
      console.error("[consult] лимит не прочитан:", c.id, (e as Error).name);
    }
    // Неудачное чтение прошлый остаток не стирает: панель покажет его со временем замера
    if (list || !this.limits.has(c.id)) this.limits.set(c.id, { at: this.now(), list });
    this.d.onChange?.();
    return list;
  }

  /** Перечитать остаток лимита по клику владельца в панели. Только у включённого консультанта: выключенного ядро не трогает. */
  async refreshLimits(id: string): Promise<void> {
    const c = this.d.list.find((x) => x.id === id);
    if (!c) throw fail(`Неизвестный консультант: ${id.slice(0, 40)}`);
    if (!c.limits) throw fail(`${c.title} остаток лимита не показывает`);
    if (this.prefs(id).on !== true) throw fail(`${c.title} выключен: остаток лимита читается только у включённого консультанта`);
    const ready = await c.available();
    if (!ready.ok) throw fail(ready.error, 503);
    if ((await this.readLimits(c)) === null) throw fail(`${c.title} не отдал остаток лимита. Попробуй ещё раз позже.`, 502);
  }

  // ---------- вопрос ----------

  /** Папка проекта годится для чтения (projectDirProblem в core/folders.ts): посторонняя папка или ссылка наружу — отказ. */
  private projectProblem(p: ConsultProject): string | null {
    const problem = projectDirProblem(p.dir, p.name);
    return problem && /не лежит прямо/.test(problem) ? `${problem.slice(0, -1)}: читать консультанту можно только папку проекта оттуда.` : problem;
  }

  /** Где лежит копия проекта для этого консультанта. Имя папки — имя папки проекта: путь стабилен между вызовами. */
  private copyDir(consultant: string, project: ConsultProject): string {
    return path.join(this.d.copies, consultant, path.basename(path.resolve(project.dir)));
  }

  private async dropCopy(dir: string) {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch (e) {
      // папку ещё держит снятый процесс консультанта: её уберёт следующая уборка или следующий вызов
      console.error("[consult] копия проекта не убрана:", (e as Error).name);
    }
  }

  /**
   * Общее начало вопроса и запроса правок: все отказы до обращения к консультанту. Синхронно — чтобы инструмент
   * Джарвиса сразу знал, отказ это или вызов пошёл. При успехе консультант помечен занятым: снять пометку —
   * обязанность perform().
   */
  private prepare(kind: "ask" | "draft", id: string, question: string, context: string, o: CallOptions): { refuse: Outcome<ConsultFail> } | Prepared {
    const c = this.d.list.find((x) => x.id === id);
    const title = c?.title ?? id;
    const sendsTo = c?.sendsTo ?? "";
    const prefs = this.prefs(id);
    const base = { title, sendsTo, effort: "", project: null as string | null, continued: false, restarted: false };
    const refuse = (code: ConsultCode, error: string) => ({ refuse: { ...base, asked: "", result: { ok: false as const, code, error }, usedToday: this.usedToday(id), dailyCap: prefs.dailyCap ?? null, limits: this.limits.get(id)?.list ?? null } });
    const draft = kind === "draft";

    if (!c) return refuse("off", `Консультанта «${id}» нет. ${this.d.list.length ? `Есть: ${this.d.list.map((x) => x.id).join(", ")}.` : "В этом ядре не подключён ни один."}`);
    if (prefs.on !== true) return refuse("off", `Консультант ${title} выключен. Включает его только владелец: выключатель «Второе мнение» в настройках под полем ввода. Скажи владельцу, зачем он нужен, и реши вопрос без него.`);
    if (draft && !c.draft) return refuse("no-drafts", `${title} правок не предлагает: он только отвечает на вопросы (consult). ${this.drafters().length ? `Черновики готовят: ${this.drafters().map((x) => x.id).join(", ")}.` : "Консультантов с черновиками в этом ядре нет."}`);
    if (draft && prefs.drafts !== true) return refuse("off", `Черновики правок у ${title} выключены. Включает их только владелец: «Черновики правок» рядом с выключателем консультанта в настройках под полем ввода. Скажи владельцу, зачем это нужно.`);
    if (o.morning) return refuse("morning", draft ? `В утреннем обходе черновики правок не готовятся: код проекта ушёл бы в ${sendsTo} без владельца. Напиши в сводке, что предлагаешь поправить.` : `В утреннем обходе консультанты не вызываются: вопрос ушёл бы в ${sendsTo} без владельца. Напиши в сводке, что стоит спросить.`);
    const vault = this.d.vaultProblem();
    if (vault) return refuse("vault", `Консультант не вызван: значения ключей сейчас нечем замаскировать перед отправкой. ${vault}`);
    if (question.length > CONSULT.question) return refuse("too-long", draft ? `Задача длиннее ${CONSULT.question} знаков: оставь в ней, что изменить и зачем, остальное перенеси в context.` : `Вопрос длиннее ${CONSULT.question} знаков: оставь в нём сам вопрос, остальное перенеси в context.`);
    if (context.length > CONSULT.context) return refuse("too-long", `Контекст длиннее ${CONSULT.context} знаков (сейчас ${context.length}): оставь только нужное для ответа.`);

    const want = o.effort?.trim().toLowerCase();
    let level = this.defaultEffort(c);
    if (want) {
      const named = c.efforts?.levels.find((l) => l.id === want);
      if (!named) return refuse("effort", c.efforts ? `Уровня мышления «${want.slice(0, 20)}» у ${title} нет. Есть: ${c.efforts.levels.map((l) => l.id).join(", ")}. Без параметра effort уйдёт ${level?.id ?? "уровень по умолчанию"} — его выбрал владелец.` : `У ${title} уровней мышления нет: убери параметр effort.`);
      level = named;
    }

    this.sweep();
    const conversationId = o.conversation?.trim();
    let saved: Conversation | undefined;
    if (conversationId) {
      if (!c.conversations) return refuse("conversation", `${title} не умеет продолжать разговор: убери параметр conversation и положи нужное из прошлого ответа в context.`);
      saved = CONVERSATION_ID.test(conversationId) ? this.load().conversations[conversationId] : undefined;
      if (!saved || saved.consultant !== id)
        return refuse("conversation", `Разговора «${conversationId.slice(0, 80)}» у этого инструмента нет: продолжать можно только разговор, который он сам создал, и только сутки после последнего вопроса. Спроси заново без conversation и положи нужное в context.`);
    }
    // Продолжение читает тот же проект, что и разговор, если вызов не назвал другой
    const project = o.project ?? saved?.project;
    if (draft && !project) return refuse("project", "Черновику нужен проект: назови проект параметром project.");
    if (project) {
      if (!c.readsProject) return refuse("project", `${title} не умеет читать папку проекта: убери параметр project и положи нужный код в context.`);
      const problem = this.projectProblem(project);
      if (problem) return refuse("project", problem);
    }
    if (this.busy.has(id)) return refuse("busy", `${title} ещё отвечает на прошлый вопрос. Дождись ответа и спроси снова.`);
    if (prefs.dailyCap && this.usedToday(id) >= prefs.dailyCap) return refuse("daily-cap", `Потолок вызовов ${title} на сегодня исчерпан: ${prefs.dailyCap} из ${prefs.dailyCap}. Потолок поставил владелец в настройках панели; счётчик обнулится завтра.`);

    this.busy.add(id);
    return { c, id, title, sendsTo, dailyCap: prefs.dailyCap ?? null, level, conversationId, project, asked: redact(question.trim()), context: redact(context) };
  }

  /**
   * Сам вызов: копия проекта, счётчик, таймаут, остаток лимита, учёт разговора. exec получает запрос без вопроса
   * (он в asked) и с папкой копии вместо папки проекта; копия жива, пока exec не вернул результат.
   */
  private async perform<R extends { ok: true; seconds: number; conversation?: string }>(p: Prepared, exec: (request: Omit<ConsultRequest, "question">) => Promise<R | ConsultFail>): Promise<Outcome<R | ConsultFail>> {
    const { c, id, title, level, conversationId, project, asked } = p;
    const sent = { title, sendsTo: p.sendsTo, effort: level?.id ?? "", project: project?.name ?? null, continued: !!conversationId, restarted: false };
    const tail = () => ({ usedToday: this.usedToday(id), dailyCap: p.dailyCap, limits: this.limits.get(id)?.list ?? null });
    const refuse = (code: ConsultCode, error: string, shown = ""): Outcome<ConsultFail> => ({ ...sent, asked: shown, result: { ok: false, code, error }, ...tail() });
    let timer: NodeJS.Timeout | undefined;
    let copy: string | null = null;
    try {
      const ready = await c.available();
      if (!ready.ok) return refuse("unavailable", ready.error);
      if (project) {
        // Консультант читает копию без секретов, а не живую папку: файла .env в копии нет физически
        const dir = this.copyDir(id, project);
        if (!path.resolve(dir).toLowerCase().startsWith(path.resolve(this.d.copies).toLowerCase() + path.sep)) return refuse("project", `Копию проекта «${project.name}» собрать негде: имя папки не годится для пути.`);
        copy = dir;
        const made = await snapshot(project.dir, dir, this.d.env?.() ?? cliEnv(), project.name);
        if ("problem" in made) return refuse("project", made.problem);
      }
      // Считаем до вызова: таймаут и ошибка сервиса тоже тратят подписку владельца
      const s = this.load();
      s.calls[id] = (s.calls[id] ?? 0) + 1;
      this.save();
      const timeoutMs = (level?.timeoutMs ?? CONSULT.timeoutMs) * (project ? CONSULT.projectFactor : 1);
      // Таймаут держит сам консультант; этот таймер — на случай, если он завис и не вернул ничего
      const late = new Promise<ConsultFail>((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, code: "timeout", error: `${title} не ответил за ${Math.round(timeoutMs / 1000)} секунд.` }), timeoutMs + 15e3);
      });
      const r = await Promise.race([exec({ context: p.context, effort: sent.effort, timeoutMs, ...(conversationId ? { conversation: conversationId } : {}), ...(project && copy ? { project: { name: project.name, dir: copy } } : {}) }), late]);
      // Остаток лимита — сразу после вызова: и в ответ Джарвису, и в панель
      const limits = await Promise.race([this.readLimits(c), new Promise<null>((resolve) => setTimeout(() => resolve(null), CONSULT.limitsWaitMs).unref())]);
      const done = () => ({ ...tail(), ...(limits ? { limits } : {}) });
      // Учёт разговора — раньше разбора ответа: разговор на диске уже есть, даже когда ответа нет
      const got = c.conversations && r.conversation && CONVERSATION_ID.test(r.conversation) ? r.conversation : undefined;
      const restarted = !!conversationId && !!got && got !== conversationId;
      if (got) {
        const now = this.now();
        if (restarted) this.forget(conversationId!);
        // В учёте — настоящая папка проекта: копия к следующему вопросу собирается заново
        s.conversations[got] = { consultant: id, created: s.conversations[got]?.created ?? now, used: now, ...(project ? { project } : {}) };
        this.save();
      }
      const { conversation: _dropped, ...rest } = r;
      // Идентификатор разговора остаётся и при отказе: к разговору можно вернуться, чтобы поправить ответ
      const talk = got ? { conversation: got } : {};
      const result = (r.ok ? { ...rest, ...talk } : { ok: false, code: r.code, error: maskVault(r.error), ...talk }) as R | ConsultFail;
      return { ...sent, restarted, asked, result, ...done() };
    } catch (e) {
      // В журнал — только имя сбоя: в тексте исключения мог оказаться вопрос
      console.error("[consult]", id, (e as Error).name);
      return refuse("failed", `${title} не ответил из-за сбоя в ядре. Остальные инструменты работают; реши вопрос без консультанта или повтори позже.`, asked);
    } finally {
      clearTimeout(timer);
      if (copy) await this.dropCopy(copy);
      this.busy.delete(id);
      this.d.onChange?.();
    }
  }

  /**
   * Спросить консультанта. Все отказы — результатом со словами, исключений наружу нет: сбой консультанта
   * не должен ронять ход Джарвиса. morning — вызов из утреннего обхода, где владельца рядом нет.
   */
  async ask(id: string, question: string, context = "", o: CallOptions = {}): Promise<ConsultOutcome> {
    const p = this.prepare("ask", id, question, context, o);
    if ("refuse" in p) return p.refuse;
    return this.perform(p, async (request) => {
      const r = await p.c.ask({ question: p.asked, ...request });
      if (!r.ok) return r;
      const full = maskVault(r.text.trim());
      if (!full) return { ok: false, code: "empty", error: `${p.title} вернул пустой ответ. Переформулируй вопрос и спроси ещё раз.`, ...(r.conversation ? { conversation: r.conversation } : {}) };
      const text = full.length > CONSULT.reply ? `${full.slice(0, CONSULT.reply)}\n\n[ответ обрезан: показано ${CONSULT.reply} знаков из ${full.length}]` : full;
      return { ...r, text };
    });
  }

  /**
   * Попросить черновик правок. Отказ до обращения к консультанту известен сразу (refused); иначе вызов пошёл
   * (pending) и вернёт список файлов с текстом «до» и «после» — правки консультанта, приложенные к копии проекта.
   * Настоящую папку проекта этот путь не трогает: запись в неё — отдельное действие владельца (core/drafts.ts).
   */
  draft(id: string, task: string, context = "", o: CallOptions = {}): { refused: DraftOutcome } | { pending: Promise<DraftOutcome>; title: string; sendsTo: string; effort: string } {
    const p = this.prepare("draft", id, task, context, o);
    if ("refuse" in p) return { refused: p.refuse };
    return {
      title: p.title,
      sendsTo: p.sendsTo,
      effort: p.level?.id ?? "",
      pending: this.perform(p, async (request): Promise<DraftResult> => {
        const r = await p.c.draft!({ task: p.asked, ...request, project: request.project! });
        if (!r.ok) return r;
        const talk = r.conversation ? { conversation: r.conversation } : {};
        const built = buildDraft(request.project!.dir, r.edits);
        if ("problem" in built) return { ok: false, code: "edits", error: `${p.title} вернул правки, которые не легли на проект, — черновик не собран. ${built.problem}`, ...talk };
        return { ok: true, summary: maskVault(String(r.summary ?? "").trim()).slice(0, DRAFT.summary), files: built.files, seconds: r.seconds, ...talk };
      }),
    };
  }
}

/** Параметры вызова от инструмента Джарвиса. project — настоящая папка проекта. */
export interface CallOptions {
  effort?: string;
  conversation?: string;
  project?: ConsultProject;
  /** Вызов из утреннего обхода, где владельца рядом нет. */
  morning?: boolean;
}

/** Вызов, прошедший все отказы общего слоя. */
interface Prepared {
  c: Consultant;
  id: string;
  title: string;
  sendsTo: string;
  dailyCap: number | null;
  level: ConsultEffort | null;
  conversationId: string | undefined;
  project: ConsultProject | undefined;
  /** Вопрос или задача и контекст после маскировки. */
  asked: string;
  context: string;
}
