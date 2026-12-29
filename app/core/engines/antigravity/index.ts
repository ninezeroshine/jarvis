// Движок Antigravity CLI (программа agy) на подписке Google владельца: исполнитель в живой папке проекта по
// протоколу ACP. Модели Gemini (Neon, Carbon, Helium и прошлые) — модели этого движка, а не отдельные движки: список
// и уровни мышления говорит сама программа, остальное — описание в core/antigravity/models.ts.
// Здесь — что движок сообщает о себе; процесс и разговор — session.ts, перевод событий — translate.ts,
// файл хуков и проверка папки проекта — setup.ts, сама программа — core/antigravity (общая с консультантом Neon).
//
// Закрыты браузер и субагенты программы; второго слоя одобрения, как классификатор Claude Code в режиме auto,
// у программы нет — всё решает ядро, в том числе «только чтение» у разведки и плана (traits).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { CATALOG, families, familyTier, freshest, programModels, type Family } from "../../antigravity/models.ts";
import { lastWords, PROGRAM, programEnv, programReady, service, troubleOf, type ProgramDeps } from "../../antigravity/program.ts";
import { onUsage, usageAnswer, type UsageGroup } from "../../antigravity/usage.ts";
import { writeAtomic } from "../../files.ts";
import type { Capture } from "../../capabilities.ts";
import { deepMode, levelModes } from "../modes.ts";
import { SignInError, signInText } from "../signin.ts";
import type { Engine, EngineLimit, EngineStatus } from "../types.ts";
import { askAntigravity } from "./ask.ts";
import { FRAME } from "./frame.ts";
import { openSession } from "./session.ts";
import { nodeProblem } from "./setup.ts";
import { isQuiet } from "./translate.ts";

export interface AntigravityDeps extends ProgramDeps {
  /** Папка настроек движка (--gemini-dir): вне проектов и вне временной папки. По умолчанию ~/.jarvis/engines/antigravity. */
  dir?: () => string;
  /** Домашняя папка со скиллами, которые программа нашла бы сама (~/.agents/skills). Подмена в проверках. */
  home?: () => string;
  /** Временная папка системы. Подмена в проверках: там папка настроек лежит во временной. */
  tmp?: () => string;
  /** Сколько ждать конца хода после отмены. Подмена в проверках. */
  cancelWaitMs?: number;
  /**
   * Файл с последним удачным списком моделей: программа отвечает на него десятки секунд, а после перезапуска ядра без
   * списка нет ни моделей, ни лимита. Путь называет тот, кто собирает движки; нет пути — список только в памяти.
   */
  modelsFile?: string;
}

/** Подписка в словах для владельца. */
const SUBSCRIPTION = "Gemini";
/** Установщик у программы свой, под каждую систему, поэтому не команда, а страница. */
const SETUP = { install: "https://antigravity.google/docs/cli/install", login: `${PROGRAM} login` };
const DAY_MS = 86400e3;
/** Пауза после неудачи: без неё программа стартовала бы перед каждым запуском. */
const RETRY_MS = 5 * 60e3;
/**
 * Срок первого ответа, пока прежнего списка нет: на медленной сети программа отвечала 50 с и дольше, и обычный срок оставлял
 * подписку без моделей. Весь этот срок не ждёт никто: общий список ядра (Engines.models) и включение подписки
 * (warmEngine в core/models.ts) отвечают раньше, а опоздавший список панель получает событием.
 */
const FIRST_LIST_MS = 120e3;

/** Список с диска; файла нет или в нём не то — null: битый файл значит «списка нет», следующий удачный ответ его перепишет. */
function savedFamilies(file: string | undefined): Family[] | null {
  if (!file) return null;
  try {
    const list = (JSON.parse(fs.readFileSync(file, "utf8")) as { families?: unknown }).families;
    const strs = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string");
    const good = (f: Partial<Family> | null): f is Family => !!f && typeof f.id === "string" && !!f.id && typeof f.title === "string" && strs(f.levels);
    return Array.isArray(list) && list.length && list.every(good) ? list.map(({ id, title, levels }) => ({ id, title, levels })) : null;
  } catch {
    return null;
  }
}

export function antigravity(d: AntigravityDeps = {}): Engine {
  let capture: Capture | undefined;
  /** at — когда программа отдала список; 0 — он с диска, и программу ещё предстоит спросить. */
  const saved = savedFamilies(d.modelsFile);
  let cache: { at: number; list: Family[] } | null = saved && { at: 0, list: saved };
  /** Когда программа последний раз не отдала список (RETRY_MS). */
  let failedAt = 0;
  /** Идущий вопрос о списке: одновременные вызовы ждут его, а не поднимают программу каждый. */
  let refreshing: Promise<void> | null = null;
  /** Кому сказать о новом списке: models() отдал прежний и ответа программы не ждал. */
  let listed: (() => void) | null = null;
  const refresh = () =>
    (refreshing ??= (async () => {
      const list = programReady(d).ok ? families(await programModels(d, cache ? undefined : FIRST_LIST_MS).catch(() => [])) : [];
      failedAt = list.length ? 0 : Date.now();
      if (!list.length) return;
      const was = JSON.stringify(cache?.list);
      cache = { at: Date.now(), list };
      if (JSON.stringify(list) !== was) listed?.();
      try {
        if (d.modelsFile) writeAtomic(d.modelsFile, JSON.stringify({ families: list }));
      } catch {
        // Диск не принял файл: список остаётся в памяти, следующий ответ попробует снова
      }
    })().finally(() => (refreshing = null)));
  /** Последнее, что программа сказала о входе: false — не вошла. */
  let signedIn = true;
  /** Окна моделей, которые программа назвала в ходах: семья → токены. */
  const windows = new Map<string, number>();
  const approved = new Map<string, string>();
  const dir = () => d.dir?.() ?? path.join(programEnv(d).USERPROFILE || os.homedir(), ".jarvis", "engines", "antigravity");
  const offered = () => (cache?.list ?? []).filter((f) => CATALOG.offered(f.id));
  /** Окна групп, в которые входят модели движка. Какие модели входят в группу, программа называет в её описании. */
  const toLimits = (groups: UsageGroup[]): EngineLimit[] | null => {
    const out: EngineLimit[] = [];
    for (const g of groups) {
      const models = offered().filter((f) => g.description.includes(f.title)).map((f) => f.id);
      if (models.length) for (const w of g.windows) out.push({ group: g.name, models, window: w.id, remainingPct: w.remainingPct, resetsAt: w.resetsAt });
    }
    return out.length ? out : null;
  };

  let asking: Promise<EngineStatus> | null = null;
  const readStatus = async (): Promise<EngineStatus> => {
    const have = programReady(d);
    const out: EngineStatus = { installed: have.ok, setup: SETUP, version: null, account: null, problem: have.ok ? null : have.error, auth: null, login: { pending: false, error: null }, windows: [], warning: null, sandbox: null, models: offered().map((f) => f.title), at: Date.now() };
    if (!have.ok) return out;
    // Команды «вошёл ли я» у программы нет: вход виден по ответу об остатке лимита, модель при этом не вызывается
    const [ver, { groups, words }] = await Promise.all([service(d, `${PROGRAM} --version`, 20e3), usageAnswer(d)]);
    out.version = /^\s*v?(\d+(?:\.\d+)+[\w.-]*)\s*$/.exec(ver.out)?.[1] ?? null;
    const node = nodeProblem();
    const trouble = groups ? null : troubleOf(words);
    // Почты и тарифа служебные команды не называют
    const account = { kind: "google", email: null, plan: null };
    if (groups) {
      signedIn = true;
      out.account = account;
      out.windows = (toLimits(groups) ?? []).map((l) => ({ group: l.group, window: l.window, usedPct: 100 - l.remainingPct, resetsAt: l.resetsAt }));
    } else if (trouble?.code === "auth") {
      signedIn = false;
      out.auth = signInText(SUBSCRIPTION);
    } else if (trouble) out.problem = `${trouble.text} Слова программы: ${lastWords(words)}`;
    else if (cache && signedIn) {
      // Google отвечает десятки секунд: молчание — не повод назвать подписку, которая уже отдавала модели, неготовой
      out.account = account;
      out.warning = "Остаток лимита не прочитан: Google не ответил вовремя.";
    } else out.problem = words ? `Antigravity CLI не сказала, вошла ли она в подписку. Слова программы: ${lastWords(words)}` : "Antigravity CLI не ответила вовремя, вход не проверен. Проверь ещё раз позже.";
    if (node) out.problem = `Движок Antigravity не запустится: ${node}.`;
    return out;
  };
  const open: Engine["query"] = (p) =>
    openSession(p, {
      d, capture, dir: dir(), home: d.home?.() ?? (programEnv(d).USERPROFILE || os.homedir()), tmp: d.tmp?.() ?? os.tmpdir(), families: () => cache?.list ?? [], approved,
      signedIn: (yes) => (signedIn = yes), onWindow: (model, tokens) => void windows.set(model, tokens), cancelWaitMs: d.cancelWaitMs,
    });

  const engine: Engine = {
    id: "antigravity",
    watchCapabilities: fn => void (capture = fn),
    title: "Antigravity CLI",
    about:
      "Исполнители на моделях Gemini через программу agy, на подписке Google. Работают в живой папке проекта с теми же карточками, что исполнители Claude. " +
      "Всё, что такой исполнитель прочитает в проекте, уходит в Google. Второго слоя одобрения у программы нет: обычные команды в режиме auto решает одно ядро. " +
      "Разведку и план он ведёт только на чтение — запись, правку и команды, кроме читающих, отклоняет ядро; план приходит итоговым текстом, режима плана с утверждением нет. Браузера и субагентов у него нет. " +
      "Может вести вкладку Джарвиса или помощника: инструменты Jarvis приходят к нему через мост ядра, правила ведущего — системной припиской, память он меняет инструментом memory.",
    // Своего режима плана с утверждением у программы нет (её режим plan — приставка к запросу, а не запрет): роли только
    // на чтение держит политика ядра — каждый вызов программы приходит в ядро хуком force_ask
    traits: { classifier: false, browser: false, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: false, skills: "index", projectRules: false, live: ["supportedCommands", "mcpServerStatus"] },
    // Google советует начинать с high на рабочих моделях Gemini, xhigh — когда high не хватило. Консультанта нет: субагентов у программы ядро не ведёт
    advice: {
      lead: { effort: "high", why: "много инструментов и поручений в одном разговоре" },
      work: { effort: "high", why: "прямой совет Google для работы с кодом" },
      plan: { effort: "high", why: "план держит всю дальнейшую работу" },
      inspect: { effort: "low", why: "много чтения, мало рассуждений" },
      review: { effort: "high", why: "проверке нужен полный разбор" },
      service: { effort: "low", why: "короткая сводка, самое дешёвое по лимиту" },
      morning: { effort: "medium", why: "сводит картину по проектам, а не копает" },
    },
    account: "Google",
    subscription: SUBSCRIPTION,
    frame: FRAME,
    // Настройки программы: её папка в проекте (.agents и ещё три имени — хуки оттуда выполняются мимо ядра; у новых имён
    // своя левая граница: self.agent и my_agent — обычный код, а не папка) и своя папка настроек движка
    // с файлом хуков, на котором держится перехват. Запись и команды с упоминанием любой из них — карточка владельцу.
    // brain/<разговор> — рабочие файлы самой программы: длинный вывод своего шага она кладёт туда (.system_generated/steps)
    // и читает инструментом Read — это чтение без карточки; остальная папка настроек на чтение закрыта отказом.
    guard: () => ({ words: [".agents", ".jarvis", /(?<![\w-])(?:\.agent|_agents?)(?![\w-])/i], dirs: [dir()], readable: [path.join(dir(), "antigravity-cli", "brain")] }),
    // Шаги плана и список, состояние и снятие своих фоновых команд: ничего не меняют, карточки на них нет ни на каком уровне
    quiet: (name, input) => isQuiet(name, input),
    /** Модель движка — семья («gemini-4-neon»); уровень мышления идёт отдельно. Принимается и название из списка программы. */
    resolve(name) {
      // Список ещё не спрашивали (старт ядра, журнал прошлого запуска): семья узнаётся по описанию
      if (!cache) return CATALOG.offered(name) ? name : null;
      const low = name.toLowerCase();
      return (offered().find((f) => f.id === name) ?? offered().find((f) => f.id.toLowerCase() === low || f.title.toLowerCase() === low))?.id ?? null;
    },
    tierOf: (model) => familyTier(model),
    /** Модель уровня — самая свежая предложенная семья линейки этого уровня у программы; списка ещё нет — по описанию. */
    tierModel(tier) {
      const own = cache ? offered().map((f) => f.id) : Object.keys(CATALOG.hints).filter((f) => CATALOG.offered(f));
      return freshest(own, tier);
    },
    /**
     * Список — у самой программы (`agy models`), кэш на сутки и на диске. Есть прежний список — он отдаётся сразу, а
     * программа спрашивается в фоне; ждут её только без списка и по force. Не ответила — прежний список, а не выдуманный.
     */
    async models(force = false) {
      if (force || ((!cache || Date.now() - cache.at > DAY_MS) && Date.now() - failedAt > RETRY_MS)) {
        const answer = refresh();
        if (force || !cache) await answer;
      }
      return offered().map((f) => ({ id: f.id, title: f.title, hint: CATALOG.hints[f.id] ?? "", efforts: [...f.levels], tier: familyTier(f.id), window: windows.get(f.id) ?? null }));
    },
    /** Пока список программы не пришёл, ядро про уровни не знает: допустим любой, негодный программа отклонит сама при старте. */
    efforts(model) {
      return cache ? (cache.list.find((f) => f.id === model)?.levels ?? []) : [...CATALOG.levels];
    },
    modes(model) {
      if (!cache) return null;
      const levels = cache.list.find((f) => f.id === model)?.levels ?? [];
      return [...levelModes(levels), deepMode(levels)];
    },
    async available() {
      const ready = programReady(d);
      if (!ready.ok) return ready;
      const problem = nodeProblem();
      if (problem) return { ok: false, error: `Движок Antigravity не запустится: ${problem}.` };
      return signedIn ? { ok: true } : { ok: true, auth: signInText(SUBSCRIPTION) };
    },
    /** Несколько вкладок панели спрашивают разом — программе уходит один набор вопросов. */
    status() {
      asking ??= readStatus().finally(() => (asking = null));
      return asking;
    },
    ask: (o) => askAntigravity(o, open),
    /**
     * Остаток подписки Google по группам моделей: служебная команда программы, модель не вызывается. Программа сказала,
     * что не вошла, — отказ словами, как у Codex; молчание и незнакомый ответ — null.
     */
    async limits() {
      const { groups, words } = await usageAnswer(d);
      if (!groups) {
        if (troubleOf(words)?.code !== "auth") return null;
        signedIn = false;
        throw new SignInError(SUBSCRIPTION);
      }
      signedIn = true;
      await engine.models();
      return toLimits(groups);
    },
    watchModels: (fn) => void (listed = fn),
    /** Тот же ответ программы, который прочитал кто-то другой (консультант Neon после вопроса), — тоже замер движка. */
    watchLimits(fn) {
      onUsage(d, (groups) => {
        const list = cache ? toLimits(groups) : null;
        if (list) fn(list);
      });
    },
    query: open,
  };
  return engine;
}
