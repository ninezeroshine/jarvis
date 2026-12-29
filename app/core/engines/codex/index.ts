// Движок Codex CLI на подписке ChatGPT владельца, выключен по умолчанию. Умеет карточку подписки в настройках (версия,
// вход, тариф, окна лимита, готовность песочницы), лимит в общем учёте («Топливо», live_state, порог владельца) и
// разговор ведущего (session.ts): вкладка Джарвиса или помощника на модели ChatGPT, инструменты ядра — мостом
// (фаза 7 плана «Jarvis на трёх подписках»), — и исполнитель в ролях работа, разведка и план: возможностей программе дано
// по максимуму, перехват ядра — хуком preToolUse (session.ts). Модели — каталог программы (model/list), видимые.
//
// Вход — способ A в своём профиле (program.ts): account/login/start {type: "chatgpt"} даёт ссылку, владелец открывает
// её сам, программа сообщает account/login/completed. Токены хранит сама программа в профиле; Jarvis их не читает.
// Аккаунт не типа chatgpt (ключ API, Bedrock) — отказ: с ним программа тратила бы деньги по счёту, а не подписку.
import fs from "node:fs";
import type { Capture } from "../../capabilities.ts";
import { protocolMethods } from "./schema.ts";
import { EFFORTS, ordinaryEffort, validEffort, withFloor } from "../../effort.ts";
import { deepMode, extraMode, levelMode, newSpeed } from "../modes.ts";
import { TIERS } from "../tiers.ts";
import type { Engine, EngineLimit, EngineStatus } from "../types.ts";
import { refused } from "../types.ts";
import { SignInError, signInText } from "../signin.ts";
import { askCodex } from "./ask.ts";
import { FRAME } from "./frame.ts";
import { codexLong, fastOff, readLimits, type CodexLimits } from "./limits.ts";
import { CODEX_FAMILIES, CODEX_TIERS, familyOf, fastRate, tierOfFamily, tierPlan, versionOf } from "./tiers.ts";
import { codexEnv, codexExe, codexHome, killTree, prepareHome, startServer, type CodexDeps } from "./program.ts";
import { CodexRpc, listModels, METHODS } from "./rpc.ts";
import { openSession } from "./session.ts";
import { accountOf, limitRows, obj, quotaOf } from "./translate.ts";

export type { CodexDeps } from "./program.ts";
export { accountOf } from "./translate.ts";

const NOT_FOUND =
  "Codex CLI не найден: ядро ищет родной codex.exe из пакета @openai/codex рядом с обёрткой codex.cmd в PATH. Владельцу: установить его (npm i -g @openai/codex) или перезапустить ядро из окна, где команда codex работает.";

/** Входят кнопкой в самой карточке (Engine.login), поэтому команды входа нет. */
const SETUP = { install: "npm install -g @openai/codex", login: null };
/** Подписка в словах для владельца. */
const SUBSCRIPTION = "ChatGPT";

/** Пауза после неудачного каталога: без неё каждый запрос моделей заново поднимает программу и ждёт её молчания. */
const RETRY_MS = 5 * 60e3;

type Raw = Record<string, unknown>;
const str = (v: unknown, max = 200): string | null => (typeof v === "string" && v ? v.slice(0, max) : null);

/** Ссылка входа из ответа account/login/start: только https на сайте OpenAI или ChatGPT — её откроет браузер владельца. */
export function loginUrl(response: unknown): { url: string; id: string } {
  const r = obj(response);
  const url = str(r?.authUrl, 4000);
  const id = str(r?.loginId, 200);
  if (r?.type !== "chatgpt" || !url || !id) throw new Error("Codex не дал ссылку входа через ChatGPT");
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error("Codex дал ссылку входа, которую не разобрать");
  }
  const host = u.hostname.toLowerCase();
  const own = ["openai.com", "chatgpt.com"].some((h) => host === h || host.endsWith(`.${h}`));
  if (u.protocol !== "https:" || !own) throw new Error(`Codex дал ссылку входа не на сайт OpenAI (${host.slice(0, 80)}): Jarvis её не открывает`);
  return { url: u.href, id };
}

const SANDBOX: Record<string, { ready: boolean; text: string }> = {
  ready: { ready: true, text: "песочница Windows готова" },
  notConfigured: { ready: false, text: "песочница Windows не настроена: ведущий на Codex пойдёт без оболочки, только с инструментами ядра" },
  updateRequired: { ready: false, text: "песочница Windows ждёт обновления: до него ведущий на Codex пойдёт без оболочки" },
};

/** Версия программы из userAgent ответа initialize: «<клиент>/<версия Codex> (…)». */
const programVersion = (ua: unknown) => /^[^/\s]+\/(\S+)/.exec(typeof ua === "string" ? ua : "")?.[1]?.slice(0, 40) ?? null;

export function codex(d: CodexDeps = {}): Engine {
  const idleMs = d.idleMs ?? 60e3;
  const loginWaitMs = d.loginWaitMs ?? 10 * 60e3;
  const home = () => codexHome(d);
  const exe = () => codexExe(codexEnv(d, home()));

  /** Служебный процесс сервера протокола: поднимается по первому вопросу и снимается после простоя. */
  let live: { rpc: CodexRpc; ready: Promise<void>; version: string | null; /** Файл программы, из которого он поднят. */ of: string; err: string; gone: boolean } | null = null;
  let idle: NodeJS.Timeout | undefined;
  const login: { pending: boolean; id: string | null; url: string | null; error: string | null; timer?: NodeJS.Timeout } = { pending: false, id: null, url: null, error: null };
  let asking: Promise<EngineStatus> | null = null;
  /** Модели из последнего удачного model/list (id программы, без скрытых): по ним уровень находит свою модель. */
  let catalog: string[] = [];
  /** Те же модели для списка панели: название, описание каталога, уровни мышления и скорости со словами программы. */
  let rows: { id: string; title: string; hint: string; efforts: { id: string; said: string }[]; speeds: { id: string; title: string; said: string }[]; effort: string | null }[] = [];
  let catalogAt = 0;
  const minimum = () => {
    const value = d.minEffort?.();
    return ordinaryEffort(value) ? value : "high";
  };
  const effectiveEffort = (model: string | null, value: string | null) => {
    const levels = rows.find(m => m.id === model)?.efforts.map(e => e.id);
    return withFloor(value, minimum(), levels?.length ? levels : EFFORTS);
  };
  /** Файл программы, от которого каталог: обновилась программа — список спрашивается заново, не дожидаясь суток. */
  let catalogOf = "";
  const build = () => {
    const file = exe();
    const s = file ? fs.statSync(file, { throwIfNoEntry: false }) : undefined;
    return s ? `${file}|${s.size}|${s.mtimeMs}` : "";
  };
  /** Когда каталог не дался (не вошёл, программа молчит): до конца паузы список моделей программу заново не поднимает. */
  let failedAt = 0;
  let capture: Capture | undefined;
  /** Для сравнения нужен каталог того же процесса, который подтвердил вход и версию. */
  const takeCatalog = (list: Raw | null, of: string, version?: string | null): string[] => {
    const shown = (Array.isArray(list?.data) ? list.data : []).map(obj).filter((o): o is Raw => !!o && o.hidden !== true);
    const got = shown
      .map((o) => {
        const id = str(o.model, 80) ?? str(o.id, 80) ?? "";
        // Уровень, которого ядро не знает, тоже в списке: что с ним можно, решают engines/modes.ts и mode-rights.ts
        const said = (v: unknown) => (Array.isArray(v) ? v : []).map(obj).filter((x): x is Raw => !!x);
        const efforts = said(o.supportedReasoningEfforts).flatMap((e) => (validEffort(e.reasoningEffort) ? [{ id: e.reasoningEffort, said: str(e.description, 160) ?? "" }] : []));
        const speeds = said(o.serviceTiers).flatMap((t) => { const tier = str(t.id, 40); return tier ? [{ id: tier, title: str(t.name, 40) ?? tier, said: str(t.description, 160) ?? "" }] : []; });
        return { id, title: str(o.displayName, 60) ?? id, hint: str(o.description, 200) ?? "", efforts, speeds, effort: str(o.defaultReasoningEffort, 20) };
      })
      .filter((m) => m.id);
    if (got.length) {
      rows = got;
      catalog = got.map((m) => m.id);
      catalogAt = Date.now();
      catalogOf = of;
      failedAt = 0;
      if (version) void capture?.(version, async () => {
        const file = exe();
        if (!file || !Array.isArray(list?.data) || !list.data.every(x => typeof obj(x)?.hidden === "boolean")
          || shown.length !== got.length || !shown.every((o, i) => Array.isArray(o.supportedReasoningEfforts)
            && o.supportedReasoningEfforts.length === got[i]!.efforts.length && got[i]!.efforts.length
            && Array.isArray(o.serviceTiers) && o.serviceTiers.length === got[i]!.speeds.length)) return null;
        const models = got.map(m => ({
          id: m.id, title: m.title, levels: m.efforts.map(e => e.id),
          speeds: m.speeds.filter(s => s.id !== "default").map(s => s.id === "priority" ? "fast" : s.id),
        }));
        // Схема — независимый источник. При её сбое сохраняем модели, но не выдаём пустоту за исчезновение методов.
        const methods = await (d.methods ? d.methods() : protocolMethods(d, file, version)).catch(() => []);
        if (of !== build()) return null;
        return { models, commands: [], methods, methodsMissing: !methods.length };
      });
    }
    return shown.map((o) => str(o.displayName, 60) ?? str(o.model, 60) ?? "").filter(Boolean);
  };
  /** Последний замер лимита (карточка, limits, сессия): срок отказа, когда ход упал по лимиту без нового замера. */
  let lastLimits: CodexLimits | null = null;
  /** Кому сказать, что режимы моделей теперь описаны иначе (watchModels). */
  let relisted: (() => void) | null = null;
  /** Доплата за режим: на аккаунте есть купленные кредиты или про них неизвестно — риск есть. */
  const moneyOf = (credits = lastLimits?.credits) => (!credits ? ("unknown" as const) : credits.has || credits.unlimited ? ("possible" as const) : ("none" as const));
  /** Новый замер. Сменилась из-за него цена или причина у режимов — список моделей в панели пора собрать заново. */
  const setLimits = (lim: CodexLimits | null) => {
    const words = () => `${moneyOf()} ${fastOff(lastLimits)}`;
    const was = words();
    lastLimits = lim;
    if (rows.length && words() !== was) relisted?.();
  };
  /** Кому отдавать замер, который пришёл не по запросу limits (сессия: перед ходом и уведомлением программы). */
  const watchers: ((list: EngineLimit[]) => void)[] = [];
  const noteLimits = (lim: CodexLimits, quiet = false) => {
    setLimits(lim);
    const rows = limitRows(lim, catalog);
    if (!quiet && rows.length) for (const fn of watchers) fn(rows);
    return rows;
  };
  /** Последнее, что программа сказала о входе: false — не вошла. */
  let signedIn = true;
  const noteSignIn = (yes: boolean) => {
    signedIn = yes;
    if (!yes) setLimits(null);
  };
  /** Окна моделей, которые программа назвала в ходах: id → токены. */
  const windows = new Map<string, number>();
  const plan = () => tierPlan(d.tiers?.());
  /** Модель уровня — самая свежая версия назначенной семьи в каталоге; каталога нет (не вошёл) — null. */
  const tierModel = (tier: (typeof TIERS)[number]) => {
    const fam = plan()[tier];
    return catalog.filter((m) => fam && familyOf(m) === fam).sort((a, b) => versionOf(b) - versionOf(a))[0] ?? null;
  };

  const close = () => {
    const was = live;
    live = null;
    if (!was || was.gone) return;
    was.rpc.end();
    // Конец ввода программа отрабатывает сама (проба 2026-12-12); не вышла за три секунды — снимается дерево
    const pid = was.rpc.pid;
    setTimeout(() => !was.gone && pid && killTree(d, pid), 3000).unref();
  };

  /** Сколько вызовов сейчас ждут ответа служебного процесса. */
  let busy = 0;
  /** Без дела процесс живёт idleMs; пока идёт вызов или вход, он нужен: сервер входа принимает ответ браузера. */
  const touch = () => {
    clearTimeout(idle);
    if (!login.pending && !busy) idle = setTimeout(close, idleMs).unref();
  };
  /** Вызов служебного процесса: на всё время вызова таймер простоя снят. */
  const use = async <T>(fn: (p: NonNullable<typeof live>) => Promise<T>): Promise<T> => {
    busy++;
    clearTimeout(idle);
    try {
      return await fn(await open());
    } finally {
      busy--;
      touch();
    }
  };

  const endLogin = (error: string | null) => {
    clearTimeout(login.timer);
    Object.assign(login, { pending: false, id: null, url: null, error, timer: undefined });
    touch();
  };

  const notify = (method: string, p: Raw) => {
    if (method === "account/login/completed" && login.pending && (p.loginId == null || p.loginId === login.id)) {
      if (p.success === true) {
        failedAt = 0;
        setLimits(null);
      }
      endLogin(p.success === true ? null : (str(p.error, 400) ?? "вход не удался"));
    }
  };

  const open = async (): Promise<NonNullable<typeof live>> => {
    // Программу обновили, а процесс прежний: спрашивать его о моделях нечего. Идущие вызовы и вход он доводит сам
    if (live && !live.gone && live.of !== build() && busy <= 1 && !login.pending) close();
    if (live && !live.gone) {
      await live.ready;
      return live;
    }
    const file = exe();
    if (!file) throw new Error(NOT_FOUND);
    prepareHome(home());
    const of = build();
    const child = startServer(d, file, home());
    const me: NonNullable<typeof live> = { rpc: null as unknown as CodexRpc, ready: Promise.resolve(), version: null, of, err: "", gone: false };
    me.rpc = new CodexRpc(child, {
      notify,
      exit: (_code, err) => {
        me.gone = true;
        me.err = err;
        // Прежний процесс, снятый по простою, выходит позже: вход, начатый в новом, он не обрывает
        if (live !== me) return;
        live = null;
        if (login.pending) endLogin("программа Codex завершилась до конца входа: начни вход заново");
      },
    });
    live = me;
    me.ready = me.rpc.call<Raw>("initialize", { clientInfo: { name: "jarvis", title: "Jarvis", version: "1" }, capabilities: null }, 20e3).then((r) => {
      me.version = programVersion(r.userAgent);
      me.rpc.notice("initialized");
    });
    try {
      await me.ready;
    } catch (e) {
      close();
      throw new Error(failText(e, me.err));
    }
    return me;
  };

  /** Ошибка вызова словами для карточки: что сказал протокол и хвост stderr программы (там её причина отказа старта). */
  const failText = (e: unknown, err: string) => {
    const tail = err
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l && !/PATH aliases/.test(l))
      .slice(-2)
      .join(" ")
      .slice(0, 300);
    return `Codex не ответил: ${(e as Error).message}${tail ? ` (${tail})` : ""}`;
  };

  const readStatus = async (): Promise<EngineStatus> => {
    const out: EngineStatus = { installed: !!exe(), setup: SETUP, version: null, account: null, problem: null, auth: null, login: { pending: login.pending, error: login.error }, windows: [], warning: null, sandbox: null, models: [], at: Date.now() };
    return use((p) => askStatus(p, out)).catch((e: Error) => ({ ...out, problem: e.message }));
  };

  const askStatus = async (p: NonNullable<typeof live>, out: EngineStatus): Promise<EngineStatus> => {
    try {
      out.version = p.version;
      const [acc, sb] = await Promise.all([p.rpc.call("account/read", { refreshToken: false }), p.rpc.call("windowsSandbox/readiness", undefined).catch(() => null)]);
      out.sandbox = SANDBOX[String(obj(sb)?.status)] ?? null;
      const { account, problem } = accountOf(acc);
      out.account = account;
      out.problem = problem;
      noteSignIn(!!account);
      if (!account) out.auth = signInText(SUBSCRIPTION);
      // Лимит и каталог — только у входа через ChatGPT: с чужим входом программе больше нечего задавать
      if (account && !problem) {
        const [lim, list] = await Promise.all([
          p.rpc.call("account/rateLimits/read", undefined).then(readLimits, (e: Error) => e),
          listModels(p.rpc).catch(() => null),
        ]);
        const warn: string[] = [];
        if (lim instanceof Error) warn.push(`Лимит не прочитан: ${lim.message.slice(0, 200)}`);
        else {
          out.windows = lim.windows.map((w) => ({ group: w.title ?? w.limit, window: w.window, usedPct: w.usedPct, resetsAt: w.resetsAt }));
          account.plan ??= lim.plan;
          if (quotaOf(lim).rejected) out.exhausted = "Лимит ChatGPT исчерпан. Дождись сброса.";
          if (lim.reached) warn.push(`Программа говорит, что лимит достигнут (${lim.reached}).`);
          if (lim.credits?.has && !lim.credits.unlimited)
            warn.push("На аккаунте есть купленные кредиты: если лимит плана кончится посреди хода, Codex начнёт тратить их. Из Jarvis это не запретить — выключи использование кредитов в настройках ChatGPT.");
        }
        out.warning = warn.join(" ") || null;
        out.models = takeCatalog(list, p.of, p.version);
        // Замер карточки — и в общий учёт: «Топливо» и порог видят то же, что карточка
        if (lim instanceof Error) setLimits(null);
        else noteLimits(lim);
      }
      out.tiers = TIERS.map((tier) => ({ tier, family: plan()[tier], model: tierModel(tier) }));
    } catch (e) {
      out.problem = failText(e, p.err);
    }
    out.login = { pending: login.pending, error: login.error };
    return out;
  };

  /** Идущий вопрос о каталоге: одновременные вызовы ждут его, а не спрашивают программу каждый. */
  let loading: Promise<void> | null = null;
  /** Вместе с каталогом узнаём допуск к Fast. Если замер недоступен, модель остаётся в списке. */
  const loadCatalog = () =>
    (loading ??= use(async (p) => {
      const { account, problem } = accountOf(await p.rpc.call("account/read", { refreshToken: false }));
      noteSignIn(!!account);
      if (account && !problem) {
        const [list, limits] = await Promise.all([
          listModels(p.rpc),
          p.rpc.call("account/rateLimits/read", undefined, 4000).then(readLimits, () => null),
        ]);
        setLimits(limits);
        takeCatalog(list, p.of, p.version);
      }
    }).finally(() => (loading = null)));

  /** Готова ли песочница Windows. Программа ответила незнакомым состоянием — это «не удалось узнать», а не «нет». */
  const askSandbox = () =>
    use(async (p) => {
      const status = String(obj(await p.rpc.call("windowsSandbox/readiness", undefined))?.status);
      if (!SANDBOX[status]) throw new Error(`программа ответила «${status.slice(0, 40)}»`);
      return SANDBOX[status].ready;
    });

  const engine: Engine = {
    id: "codex",
    usedMethods: METHODS,
    watchCapabilities: fn => void (capture = fn),
    title: "ChatGPT (Codex)",
    about:
      "Подписка ChatGPT через программу Codex в отдельном профиле Jarvis (~/.jarvis/engines/codex): вход, тариф и остаток лимитов. " +
      "Может вести вкладку Джарвиса или помощника: инструменты Jarvis приходят к нему через мост ядра, правила ведущего — системной припиской, память он меняет инструментом memory; песочница ведущего только на чтение. " +
      "Исполнитель — работа с правками (своя песочница с сетью, веб-поиск, свои субагенты, MCP владельца и браузер агентов), разведка и план только на чтение; правила ядра и уровни допуска держит перехват ядра на каждом вызове. " +
      "Вход только через ChatGPT; вход ключом API Jarvis отклоняет. Всё, что ведущий и исполнители прочитают, уходит в OpenAI.",
    // Ведущий и исполнитель во всех ролях. classifier: false — своего слоя одобрения ядро у
    // программы не признаёт, всё, что дошло до решения запуска, судит политика ядра. subagents: false — это субагенты,
    // которых объявляет ядро (консультант); свои субагенты программы у исполнителя с правками есть (session.ts).
    // Режима плана с утверждением нет (plan): план — роль «план» итоговым текстом. Правила ведущего — припиской ядра.
    traits: { classifier: false, browser: true, subagents: false, transcript: false, plan: false, readOnly: true, lead: true, worker: true, ownerMcp: true, skills: "index", projectRules: false, live: ["compact", "mcpServerStatus"] },
    mcpKinds: ["stdio", "http"],
    frame: FRAME,
    // Уровень задаётся явно: по умолчанию рабочая и старшая модели ChatGPT идут на low
    get minEffort() { return minimum(); },
    get advice() {
      const base = { effort: minimum(), why: "наименьший уровень мышления в настройках ChatGPT" };
      return { lead: base, helper: base, work: base, plan: base, inspect: base, review: base, consult: base, service: base, morning: base };
    },
    account: SUBSCRIPTION,
    // Порог лимита ChatGPT по умолчанию 90 %, владелец меняет его в карточке (Settings.engineGuards)
    guardPct: 90,
    tierChoice: { families: () => [...new Set([...CODEX_FAMILIES, ...catalog.map(familyOf).filter((f): f is string => !!f)])], defaults: CODEX_TIERS },
    family: (model) => familyOf(model),
    tierOf: (model) => tierOfFamily(plan(), familyOf(model)),
    tierModel: (tier) => tierModel(tier),
    modelTitle: (model) => rows.find((m) => m.id === model)?.title ?? null,
    /**
     * Модель по имени: id или название из каталога программы. Каталога ещё нет (ядро только стартовало, запись журнала) —
     * имя вида «gpt-<версия>-<семья>» семьи реестра; модель, которой нет у аккаунта, программа отклонит при старте хода.
     */
    resolve(name) {
      const low = name.toLowerCase();
      if (rows.length) return (rows.find((m) => m.id === name) ?? rows.find((m) => m.id.toLowerCase() === low || m.title.toLowerCase() === low))?.id ?? null;
      return /^gpt-\d+(?:\.\d+)?-[a-z]+$/.test(name) && CODEX_FAMILIES.includes(familyOf(name) ?? "") ? name : null;
    },
    /** Список — у самой программы (model/list), кэш на сутки или до её обновления; не вошёл или программа молчит — прежний список и пауза до новой попытки. */
    async models(force = false) {
      if (force || ((!catalogAt || Date.now() - catalogAt > 86400e3 || build() !== catalogOf) && Date.now() - failedAt > RETRY_MS)) {
        const before = catalogAt;
        await loadCatalog().catch(() => undefined);
        if (catalogAt === before) failedAt = Date.now();
      }
      return rows.map((m) => ({ id: m.id, title: m.title, hint: m.hint, efforts: m.efforts.map((e) => e.id), tier: tierOfFamily(plan(), familyOf(m.id)), window: windows.get(m.id) ?? null }));
    },
    /** Пока каталог не пришёл, ядро про уровни не знает: допустим любой, негодный программа отклонит сама при старте. */
    efforts: (model) => (rows.length ? (rows.find((m) => m.id === model)?.efforts.map((e) => e.id) ?? []) : EFFORTS),
    /**
     * Уровни и скорости модели словами каталога. Доплату программа отдельно не называет: на аккаунте есть купленные
     * кредиты или про них неизвестно — риск есть. Стандартная скорость (default) — отсутствие выбора, а не режим.
     */
    modes(model) {
      if (!rows.length) return null;
      const row = rows.find((m) => m.id === model);
      if (!row) return [];
      const money = moneyOf();
      return [
        ...row.efforts.map((e) => levelMode(e.id, e.said, e.id === "ultra" ? { money, off: undefined } : e.id === codexLong.level ? { money, long: true } : {})),
        deepMode(row.efforts.map((e) => e.id)),
        ...row.speeds.filter((s) => s.id !== "default").map((s) => {
          if (s.id !== "priority") return newSpeed(s.id, s.title, s.said);
          const rate = fastRate(row.id);
          return extraMode("fast", { money, off: fastOff(lastLimits), ...(rate ? { rate } : {}) });
        }),
      ];
    },
    async available() {
      if (!exe()) return { ok: false, error: NOT_FOUND };
      return signedIn ? { ok: true } : { ok: true, auth: signInText(SUBSCRIPTION) };
    },
    /**
     * Лимит подписки для общего учёта: служебный вызов, модель не вызывается. Не вошёл или вошёл не через ChatGPT —
     * отказ словами (панель покажет его у строки лимита), а не пустой замер.
     */
    long: codexLong,
    jobReading: () => lastLimits,
    limits: () =>
      use(async (p) => {
        const { account, problem } = accountOf(await p.rpc.call("account/read", { refreshToken: false }));
        noteSignIn(!!account);
        if (!account) throw new SignInError(SUBSCRIPTION);
        if (problem) throw new Error(problem);
        const lim = await p.rpc.call("account/rateLimits/read", undefined).then(readLimits, (error) => {
          setLimits(null);
          throw error;
        });
        return noteLimits(lim, true);
      }),
    watchLimits(fn) {
      watchers.push(fn);
    },
    watchModels: (fn) => void (relisted = fn),
    /** Несколько вкладок панели спрашивают разом — программе уходит один набор вопросов. */
    status() {
      asking ??= readStatus().finally(() => (asking = null));
      return asking;
    },
    async login() {
      if (login.pending && login.url) return { url: login.url };
      return use(async (p) => {
        const got = loginUrl(await p.rpc.call("account/login/start", { type: "chatgpt" }));
        Object.assign(login, { pending: true, id: got.id, url: got.url, error: null });
        login.timer = setTimeout(() => void engine.cancelLogin!().then(() => (login.error = "время входа вышло: начни вход заново")), loginWaitMs);
        login.timer.unref();
        return { url: got.url };
      });
    },
    async cancelLogin() {
      if (!login.pending) return;
      const id = login.id;
      endLogin(null);
      if (live && !live.gone && id) await live.rpc.call("account/login/cancel", { loginId: id }).catch(() => undefined);
    },
    async ask(o) {
      const file = exe();
      if (!file) throw new Error(NOT_FOUND);
      o.signal.throwIfAborted();
      prepareHome(home());
      return askCodex(o, { d, home: home(), exe: file, signedIn: noteSignIn, effectiveEffort });
    },
    // Разговор ведущего или исполнителя: режим песочницы и перехват — по запуску (q.run), session.ts
    query: (q) => {
      const file = exe();
      if (!file) return refused(NOT_FOUND);
      try {
        prepareHome(home());
      } catch (e) {
        return refused(`Профиль Codex не подготовлен: ${(e as Error).message}`);
      }
      const of = build();
      return openSession(q, {
        d,
        home: home(),
        exe: file,
        // Готовность песочницы спрашивает служебный процесс: сессия стартует сразу с нужными флагами. Не ответил — второй
        // раз спрашивается уже новый процесс; занятый другим вызовом или входом не снимается
        sandboxReady: () =>
          askSandbox().catch(() => {
            if (!busy && !login.pending) close();
            return askSandbox();
          }),
        effectiveEffort,
        defaultEffort: (model, list) => {
          if (list !== undefined) takeCatalog(list as Raw, of);
          return rows.find((m) => m.id === model)?.effort;
        },
        tierModel: (tier, list) => {
          if (list !== undefined) takeCatalog(list as Raw, of);
          return tierModel(tier);
        },
        hasPersistent: (model) => !!rows.find(m => m.id === model)?.efforts.some(x => x.id === codexLong.level),
        hasFast: (model) => !!rows.find((m) => m.id === model)?.speeds.some((s) => s.id === "priority"),
        onLimits: (lim) => void noteLimits(lim),
        lastLimits: () => lastLimits,
        signedIn: noteSignIn,
        onWindow: (model, tokens) => void windows.set(model, tokens),
        cancelWaitMs: d.cancelWaitMs,
      });
    },
  };
  return engine;
}
