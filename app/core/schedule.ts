// Настройки и расписание внутри ядра: работают, пока ядро запущено (автозапуска с Windows нет — решение владельца).
// Хранится в %LOCALAPPDATA%\Jarvis\settings.json: основная подписка и роли (модель, мышление и резервы каждой работы),
// утренний обход, автономность, порог защиты лимита, уровень допуска вкладки Джарвиса, лимит автоцепочки, статусы проектов
// (закреплённые / на паузе / архив), разрешённые сайты, настройки консультантов и браузер владельца у агентов.
import fs from "node:fs";
import { ordinaryEffort } from "./effort.ts";
import path from "node:path";
import { paths } from "./paths.ts";
import { DamagedFile, keepBroken, readJson, writeAtomic } from "./files.ts";
import { cleanAutoHandoff, DEFAULT_AUTO_HANDOFF, type AutoHandoffPrefs } from "./handoff.ts";
import type { FolderSettings } from "./folders.ts";
import { ACCESS_DEFAULT, cleanAccess, cleanNormal, NORMAL_DEFAULT, type Access, type NormalBase } from "./access.ts";
import { MEM_FLOOR_DEFAULT, validMemFloor } from "./machine.ts";
import { validTier, type Tier } from "./engines/tiers.ts";
import { BARE_ENGINE } from "./engines/types.ts";
import { autoRoles, cleanRoles, migrateRoles, type RolePicks } from "./roles.ts";

export const AUTONOMY_MODES = ["delegate", "inspect", "propose"] as const;
export type AutonomyMode = (typeof AUTONOMY_MODES)[number];

export const PROJECT_STATUSES = ["active", "pinned", "paused", "archived"] as const;
export type ProjectStatus = (typeof PROJECT_STATUSES)[number];

/** Настройки одного консультанта (core/consult.ts). Меняет их только владелец в панели; в self_config этого поля нет. */
export interface ConsultantPrefs {
  on?: boolean;
  /** Уровень мышления по умолчанию — id из списка уровней самого консультанта. */
  effort?: string;
  /** Потолок вызовов в день. Нет поля — потолка нет. */
  dailyCap?: number;
  /** Черновики правок: консультант может готовить патч для проекта. Отдельный выключатель, по умолчанию выключен. */
  drafts?: boolean;
}
export const CONSULT_CAP_MAX = 500;
export function validConsultCap(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= CONSULT_CAP_MAX;
}

/** Консультаций старшей модели на запуск исполнителя по умолчанию и потолок настройки (решение 06.12). */
export const CONSULTS_DEFAULT = 2;
export const CONSULTS_MAX = 5;
export function validConsults(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= CONSULTS_MAX;
}
/** Порог своего лимита старшей модели, который ставит разовый переезд, если владелец своего не задавал (решение 06.12). */
export const TOP_GUARD_DEFAULT = 80;
/** Ревизия переезда на уровни моделей: настройки (tiersRev) и профили помощников (leads.json). */
export const TIERS_REV = 1;

/**
 * Разовый переезд настроек на уровни моделей (решение владельца 06.12). Чистая функция над разобранным файлом: имя
 * модели → ссылка на её уровень (refOf — claudeTierRef из core/engines/claude.ts: null — значение остаётся, в том числе
 * у семьи, которая не ведёт свой уровень, как «haiku»); Джарвис — на рабочий уровень в любом случае; порог Fable
 * становится порогом старшей модели, а если владелец своего не задавал — 80 %. Прежнее поле fableGuardPct остаётся в
 * файле как было: код до переезда после отката найдёт свой порог (приёмка 06.12). Возвращает, что было у Джарвиса до
 * переезда (для заметки в его ленте), или null — переезд уже шёл.
 */
export function migrateTiers(raw: Record<string, unknown>, refOf: (model: string) => string | null): { jarvisFrom: string } | null {
  if (raw.tiersRev === TIERS_REV) return null;
  const ref = (v: unknown): unknown => (typeof v !== "string" || /^tier:/i.test(v.trim()) ? v : (refOf(v.trim()) ?? v));
  const jarvisFrom = typeof raw.jarvisModel === "string" && raw.jarvisModel.trim() ? raw.jarvisModel.trim() : "default";
  raw.jarvisModel = "tier:mid";
  if (raw.inspectModel !== undefined) raw.inspectModel = ref(raw.inspectModel);
  raw.topGuardPct = validGuardPct(raw.topGuardPct) ? raw.topGuardPct : validGuardPct(raw.fableGuardPct) ? raw.fableGuardPct : TOP_GUARD_DEFAULT;
  raw.tiersRev = TIERS_REV;
  return { jarvisFrom };
}

/**
 * Копия файла рядом перед разовым переездом формата (приёмка 06.12): «<файл>.<suffix>», одна — повторный переезд её
 * не перезаписывает. Откат на прежний код — вернуть копию на место. Сбой копирования переезд не останавливает.
 */
export function backupOnce(file: string, suffix: string): void {
  try {
    fs.copyFileSync(file, `${file}.${suffix}`, fs.constants.COPYFILE_EXCL);
  } catch {
    // копия уже есть или файла нет
  }
}

/** Копия перед переездом на уровни моделей: «<файл>.before-tiers-<ревизия>». */
export const backupBeforeTiers = (file: string) => backupOnce(file, `before-tiers-${TIERS_REV}`);

/**
 * Поля выбора модели до ролей. Ядро читает их один раз, при переезде на роли (migrateRoles), и больше нигде не показывает,
 * но в файле хранит как были: прежний код после отката найдёт свои.
 */
const BEFORE_ROLES = ["jarvisModel", "jarvisFallbacks", "inspectModel", "jarvisEffort", "workerEffort", "inspectEffort"] as const;
/** Их значения по файлам: в объекте настроек им не место — он целиком уходит в ответы панели. */
const beforeRoles = new Map<string, Record<string, unknown>>();

/**
 * Браузер агентов (core/browser.ts): сервер chrome-devtools, профиль Chrome «Агенты Jarvis». Включает только владелец
 * в панели; в self_config этого поля нет. Списка сайтов нет (с 12.12): сайты открываются без карточки.
 */
export interface BrowserPrefs {
  on: boolean;
}

/**
 * «Арсенал»: что владелец выключил и какие серверы MCP нужны каждому исполнителю с правками. Скиллы и серверы лежат в
 * чужих папках и файлах, ядро их не правит — выключатель живёт здесь.
 */
export interface ArsenalPrefs {
  skillsOff: string[];
  mcpOff: string[];
  /** Серверы каждому исполнителю с ролью «работа»: по умолчанию документация библиотек. */
  mcpAlways: string[];
}
export const ARSENAL_DEFAULT: ArsenalPrefs = { skillsOff: [], mcpOff: [], mcpAlways: ["context7"] };
/** Список имён скиллов или серверов: без пустых, длинных и повторов. null — это не список. */
export function cleanNames(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  return [...new Set(v.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter((x) => x && x.length <= 200))].slice(0, 500);
}
export function cleanArsenal(v: unknown): ArsenalPrefs {
  const a = (v && typeof v === "object" ? v : {}) as Partial<Record<keyof ArsenalPrefs, unknown>>;
  return { skillsOff: cleanNames(a.skillsOff) ?? [], mcpOff: cleanNames(a.mcpOff) ?? [], mcpAlways: cleanNames(a.mcpAlways) ?? [...ARSENAL_DEFAULT.mcpAlways] };
}

/** Папки памяти и проектов (FolderSettings) — только из панели владельца: в self_config этих полей нет. */
export interface Settings extends FolderSettings {
  morning: { enabled: boolean; time: string }; // «ЧЧ:ММ» по местному времени
  lastMorning: string | null; // дата последнего обхода, ГГГГ-ММ-ДД
  /** Основная подписка: id программы (core/engines). Пусто — первая включённая, которая умеет вести разговор. */
  mainEngine: string;
  /**
   * Кто на чём работает: модель, мышление и резервы каждой роли (core/roles.ts). Пустая модель — «авто»: основная подписка,
   * уровень роли. Ссылку («tier:mid») ядро разбирает при каждом запуске, поэтому новая версия семьи подхватывается сама.
   */
  roles: RolePicks;
  /** Первый запуск пройден. Файл настроек уже был — пройден: у владельца всё настроено. */
  setupDone: boolean;
  /** Уровень автономности Джарвиса: delegate — запускает сам, inspect — сам только чтение/план, propose — всё карточкой. */
  autonomy: AutonomyMode;
  /**
   * Порог недельного лимита программы, чей лимит ведёт само ядро (Engine.metered), в процентах: выше него сводки ждут, а
   * запуск без названной модели и обход идут на лёгкой модели. У остальных программ порог свой (engineGuards).
   */
  limitGuardPct: number;
  /**
   * Порог своего недельного лимита старшей модели (%; бывший fableGuardPct): не ниже него консультант внутри запуска
   * недоступен (отказ со словами), запуск на ней, который начинает сам ведущий, ложится карточкой, в утреннем обходе —
   * отказ. null — равен общему порогу limitGuardPct. Меняет только владелец в панели: в self_config этого поля нет.
   */
  topGuardPct: number | null;
  /**
   * Сколько раз за запуск исполнитель может позвать консультанта старшей модели (субагент, которого объявляет ядро).
   * 0 — консультант выключен. По умолчанию 2. Меняет только владелец в панели: в self_config этого поля нет.
   */
  consultCap: number;
  /** Отметка разового переезда настроек на уровни моделей (migrateTiers). Нет — переезд ещё не шёл. */
  tiersRev?: number;
  /**
   * Прежнее поле порога Fable — только для отката на код до уровней: ядро его не читает и не меняет, а хранит как было,
   * чтобы старый код нашёл свой порог (приёмка 06.12). Нет — у владельца его не было.
   */
  fableGuardPct?: number | null;
  /**
   * Порог лимита подписки движков не по умолчанию (%), по большему из окон группы лимита модели: не ниже него запуск
   * на такой модели, который начинает сам Джарвис, ложится карточкой. Решение владельца 25.11: стоп на 95 % лимита Google.
   * Меняет только владелец в панели.
   */
  engineGuardPct: number;
  /**
   * Уровень допуска вкладки Джарвиса (core/access.ts): с ним идут его разговор, его исполнители и ручная сессия владельца.
   * У помощника уровень — в его профиле. Меняет только владелец в строке ввода; в self_config этого поля нет.
   */
  jarvisAccess: Access;
  /**
   * Что Обычный уровень пропускает сам — прежние автоодобрение безопасных команд и доверенные категории владельца.
   * Ядро снимает их значения из прежних полей файла (autoApprove, trust) при первом чтении, дальше хранит здесь: Обычный
   * остаётся ровно прежним. В панели не меняется: вместо этих выключателей владелец выбирает уровень.
   */
  normal: NormalBase;
  /** Сколько раз подряд Джарвис может сам запустить воркера по цепочке отчётов без ответа владельца. */
  autoChainLimit: number;
  /** Явные статусы проектов (id проекта → pinned | paused | archived). Отсутствие ключа означает «active». */
  projectStatus: Record<string, Exclude<ProjectStatus, "active">>;
  /** Закрепления панели хранят только идентификаторы из индекса истории. */
  pinnedSessions: string[];
  /** Сайты, страницы которых Джарвис открывает без вопроса. Домен попадает сюда кликом владельца по карточке. */
  webDomains: string[];
  /** Консультанты (core/consult.ts): id → включён ли, уровень мышления, потолок вызовов в день. Только из панели владельца. */
  consultants: Record<string, ConsultantPrefs>;
  /** Браузер владельца у Джарвиса и исполнителей. По умолчанию выключен. */
  browser: BrowserPrefs;
  /**
   * Выключатели движков (core/engines): id → включён ли. Нет записи — Engine.defaultOn (Claude Code включён, остальные
   * выключены); пишется только отличие от него. По умолчанию пусто. Только из панели владельца.
   */
  engines: Record<string, EnginePrefs>;
  engineMinEffort: Record<string, string>;
  /**
   * Уровни моделей движка, которые владелец назначил сам: id движка → уровень → семья модели («sol»), null — у уровня
   * модели нет. Нет записи — назначение из реестра движка (у Codex — решение владельца 12.12: Astra, Sol, Luna).
   * Хранятся отдельно от выключателя и переживают его. Только из панели владельца: в self_config этого поля нет.
   */
  engineTiers: Record<string, Partial<Record<Tier, string | null>>>;
  /**
   * Свой порог лимита подписки движка (%): id движка → порог. Нет записи — порог из реестра движка (у Codex 90 %,
   * решение владельца 12.12), а у движка без своего — engineGuardPct. Только из панели владельца: в self_config этого поля нет.
   */
  engineGuards: Record<string, number>;
  /**
   * Автопересменка ведущих (core/handoff.ts): выключатель и порог контекста. По умолчанию включена, 200 тыс. токенов
   * (решение владельца 2026-12-03). Только из панели владельца: в self_config этого поля нет.
   */
  autoHandoff: AutoHandoffPrefs;
  /**
   * Пачка отчётов (Lead.holdUntil в core/lead.ts): сколько минут готовый отчёт исполнителя ждёт, пока у того же ведущего
   * ещё работают исполнители, чтобы уйти ведущему одним ходом с остальными. 0 — выключено, каждый отчёт уходит сразу.
   * Замер 05.12: 15 из 25 ходов Джарвиса начаты отчётами. Только из панели владельца: в self_config этого поля нет.
   */
  reportWaitMin: number;
  /**
   * Предел шагов на ход у исполнителя с правками (roleTurns даёт разведке и плану их долю). Действует со следующего
   * подъёма процесса. Только из панели владельца: в self_config этого поля нет.
   */
  workerTurns: number;
  /**
   * Сжимать контекст исполнителя после стольких тысяч токенов (CLAUDE_CODE_AUTO_COMPACT_WINDOW в запуске; 0 — не
   * передавать, окно выбирает Claude Code). Решение владельца 06.12 по замеру недели 29.11–06.12: у исполнителей пик
   * контекста в сессии — медиана 287 тыс., доля чтения сверх 400 тыс. — 7 % их расхода. Действует со следующего подъёма
   * процесса. Только из панели владельца: в self_config этого поля нет.
   */
  workerCompactK: number;
  /**
   * Подсказка следующей реплики под лентой ведущего (Джарвиса и помощников): отдельный запрос модели после каждого хода.
   * По умолчанию выключена (решение владельца 06.12). Действует со следующего подъёма процесса ведущего. Только из панели
   * владельца: в self_config этого поля нет.
   */
  leadSuggestions: boolean;
  /**
   * Запуск исполнителя ждёт старта, пока свободной физической памяти меньше стольких ГБ (core/machine.ts); 0 — не ждёт.
   * Авария 11.12: память кончилась, компьютер встал. По умолчанию 6. Только из панели владельца: в self_config этого поля нет.
   */
  memFloorGb: number;
  /** Выключенные скиллы и серверы MCP, серверы для каждого. Только из панели владельца: в self_config этого поля нет. */
  arsenal: ArsenalPrefs;
  /** Раз в сутки сверять версии программ с вышедшими (core/updates.ts). Только из панели владельца: в self_config этого поля нет. */
  updateCheck: boolean;
  autoCleanup: boolean;
}

/**
 * Выключатель движка исполнителя — другой программы, на которой работают исполнители. Включает только владелец
 * в панели; в self_config этого поля нет.
 */
export interface EnginePrefs {
  on: boolean;
}

/**
 * Предел шагов на ход у исполнителя с правками. Замер 29.11–05.12: 54 хода «работы» дошли до подсказки при пределе 150,
 * 37 из них ведущий продолжал отдельным ходом; зацикливания среди них не было. По умолчанию 300 — вдвое, как просил владелец.
 */
export const WORKER_TURNS_DEFAULT = 300;

/** Окно автосжатия исполнителя в тысячах токенов: 0 — не передавать; иначе от 100 до 1000 — пределы самой переменной Claude Code. */
export const WORKER_COMPACT_DEFAULT = 400;
export const WORKER_COMPACT_MIN = 100;
export const WORKER_COMPACT_MAX = 1000;
export function validWorkerCompact(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && (v === 0 || (v >= WORKER_COMPACT_MIN && v <= WORKER_COMPACT_MAX));
}

/** Папки из файла настроек. Годится ли папка, решают правка (planFolders) и обход (scanFolders в core/folders.ts). */
function cleanFolders(raw: Record<string, unknown>): FolderSettings {
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((d): d is string => typeof d === "string" && path.isAbsolute(d)) : undefined);
  const roots = list(raw.projectRoots), dirs = list(raw.projectDirs);
  return { ...(typeof raw.memoryDir === "string" && raw.memoryDir ? { memoryDir: raw.memoryDir } : {}), ...(roots ? { projectRoots: roots } : {}), ...(dirs ? { projectDirs: dirs } : {}) };
}

const FILE = path.join(paths.data, "settings.json");
export const DEFAULT_SETTINGS: Settings = {
  morning: { enabled: true, time: "09:00" },
  lastMorning: null,
  mainEngine: "",
  roles: autoRoles(),
  setupDone: false,
  autonomy: "delegate",
  limitGuardPct: 85,
  topGuardPct: TOP_GUARD_DEFAULT,
  consultCap: CONSULTS_DEFAULT,
  tiersRev: TIERS_REV,
  engineGuardPct: 95,
  jarvisAccess: ACCESS_DEFAULT,
  normal: { ...NORMAL_DEFAULT },
  autoChainLimit: 2,
  projectStatus: {},
  pinnedSessions: [],
  webDomains: [],
  consultants: {},
  browser: { on: false },
  engines: {},
  engineTiers: {},
  engineMinEffort: {},
  engineGuards: {},
  autoHandoff: { ...DEFAULT_AUTO_HANDOFF },
  reportWaitMin: 0,
  workerTurns: WORKER_TURNS_DEFAULT,
  workerCompactK: WORKER_COMPACT_DEFAULT,
  leadSuggestions: false,
  memFloorGb: MEM_FLOOR_DEFAULT,
  arsenal: structuredClone(ARSENAL_DEFAULT),
  updateCheck: true,
  autoCleanup: true,
};
/**
 * С чем ядро работает, пока файл настроек не прочитан: у каждой настройки, которая что-то разрешает без владельца, —
 * самое строгое значение. Обычные умолчания здесь не годятся: у владельца могло стоять строже.
 */
export const SAFE_SETTINGS: Settings = {
  ...DEFAULT_SETTINGS,
  morning: { ...DEFAULT_SETTINGS.morning, enabled: false },
  // Файл был, хоть и не прочитан: мастер первого запуска выключил бы подписки, которые владелец уже настроил
  setupDone: true,
  autonomy: "propose",
  jarvisAccess: "normal",
  normal: { autoApprove: false, servers: false, projectDeletes: false },
  autoChainLimit: 0,
  // Сервер каждому исполнителю — чужая программа и сеть без спроса; какие серверы владелец выключил, из битого файла не узнать
  arsenal: { ...DEFAULT_SETTINGS.arsenal, mcpAlways: [] },
  updateCheck: false,
  autoCleanup: false,
};
const MAX_WEB_DOMAINS = 200;

/** Домен страницы без www, или null, если это не адрес http(s). */
export function hostOf(url: unknown): string | null {
  try {
    const u = new URL(String(url));
    return u.protocol === "http:" || u.protocol === "https:" ? u.hostname.toLowerCase().replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}

/** Список доменов из настроек или запроса: только похожее на имя узла, без повторов. */
export function cleanDomains(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  const out = v.filter((d): d is string => typeof d === "string").map((d) => d.trim().toLowerCase().replace(/^www\./, "")).filter((d) => /^[a-z0-9.-]{1,253}$/.test(d));
  return [...new Set(out)].slice(0, MAX_WEB_DOMAINS);
}
/**
 * Настройки консультантов из файла: id обычного вида, поля известного вида, пустые записи выброшены.
 * Значение true — запись до 2026-11-22, когда у консультанта был только выключатель. Есть ли такой консультант
 * и такой уровень, проверяет общий слой в момент вызова: здесь реестр неизвестен.
 */
export function cleanConsultants(v: unknown): Record<string, ConsultantPrefs> {
  const out: Record<string, ConsultantPrefs> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [id, raw] of Object.entries(v)) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(id)) continue;
    const r = (raw === true ? { on: true } : raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const p: ConsultantPrefs = {};
    if (r.on === true) p.on = true;
    if (typeof r.effort === "string" && /^[a-z0-9-]{1,20}$/.test(r.effort)) p.effort = r.effort;
    if (validConsultCap(r.dailyCap)) p.dailyCap = r.dailyCap;
    if (r.drafts === true) p.drafts = true;
    if (Object.keys(p).length) out[id] = p;
  }
  return out;
}
/**
 * Выключатели движков из файла (core/engines): id обычного вида и явное true или false; остальное — как будто записи
 * нет (решает Engine.defaultOn). Есть ли такой движок, знает реестр ядра: здесь он неизвестен.
 */
export function cleanEngines(v: unknown): Record<string, EnginePrefs> {
  const out: Record<string, EnginePrefs> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [id, raw] of Object.entries(v)) {
    const on = raw && typeof raw === "object" ? (raw as { on?: unknown }).on : undefined;
    if (/^[a-z][a-z0-9-]{0,30}$/.test(id) && typeof on === "boolean") out[id] = { on };
  }
  return out;
}
const ENGINE_ID = /^[a-z][a-z0-9-]{0,30}$/;
/** Семья модели в назначении уровня: слово из имени модели («sol», «gemini-4-neon»). */
export const FAMILY_WORD = /^[a-z0-9][a-z0-9.-]{0,39}$/;

/**
 * Назначения уровней из файла: id движка обычного вида, уровень из списка, семья — слово или null. Есть ли такая
 * семья у движка, знает реестр ядра (проверка — при записи из панели).
 */
export function cleanEngineTiers(v: unknown): Record<string, Partial<Record<Tier, string | null>>> {
  const out: Record<string, Partial<Record<Tier, string | null>>> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [id, raw] of Object.entries(v)) {
    if (!ENGINE_ID.test(id) || !raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const picks: Partial<Record<Tier, string | null>> = {};
    for (const [t, fam] of Object.entries(raw)) if (validTier(t) && (fam === null || (typeof fam === "string" && FAMILY_WORD.test(fam)))) picks[t] = fam;
    if (Object.keys(picks).length) out[id] = picks;
  }
  return out;
}

/** Свои пороги движков из файла: id обычного вида, порог от 50 до 100. */
export function cleanEngineGuards(v: unknown): Record<string, number> {
  const out: Record<string, number> = {};
  if (!v || typeof v !== "object" || Array.isArray(v)) return out;
  for (const [id, pct] of Object.entries(v)) if (ENGINE_ID.test(id) && validGuardPct(pct)) out[id] = Math.round(pct);
  return out;
}

/** Настройки браузера из файла: включён — только явное true. Прежний список сайтов (до 12.12) пропускается. */
export function cleanBrowser(v: unknown): BrowserPrefs {
  const r = (v && typeof v === "object" && !Array.isArray(v) ? v : {}) as Record<string, unknown>;
  return { on: r.on === true };
}
export const AUTO_CHAIN_MAX = 10;
/** Позже этого часа обход не догоняем: вечером он бесполезен. */
const LATEST_HOUR = 22;

const pad = (n: number) => String(n).padStart(2, "0");
export const localDate = (d = new Date()) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;

export function validAutonomy(v: unknown): v is AutonomyMode {
  return typeof v === "string" && (AUTONOMY_MODES as readonly string[]).includes(v);
}

/** Порог защиты лимита: число от 50 до 100. */
export function validGuardPct(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v) && v >= 50 && v <= 100;
}

export function validChainLimit(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= AUTO_CHAIN_MAX;
}

/** Потолок ожидания пачки отчётов, минут: дольше отчёт не ждёт никогда. */
export const REPORT_WAIT_MAX = 30;
/** Ожидание пачки отчётов: целые минуты от 0 (выключено) до REPORT_WAIT_MAX. */
export function validReportWait(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= REPORT_WAIT_MAX;
}

export const WORKER_TURNS_MIN = 100;
export const WORKER_TURNS_MAX = 1000;
/** Предел шагов исполнителя с правками: целое от WORKER_TURNS_MIN до WORKER_TURNS_MAX. */
export function validWorkerTurns(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= WORKER_TURNS_MIN && v <= WORKER_TURNS_MAX;
}
/**
 * Предел шагов по роли от настройки владельца. Разведка и план только читают, их предел — потолок расхода на чтение:
 * в прежнем соотношении 25 и 35 к 150 (при 300 — 50 и 70). Ручная сессия владельца — как работа.
 */
export function roleTurns(role: "inspect" | "plan" | "work" | null, work: number): number {
  return role === "inspect" ? Math.round(work / 6) : role === "plan" ? Math.round((work * 7) / 30) : work;
}

export function validProjectStatus(v: unknown): v is ProjectStatus {
  return typeof v === "string" && (PROJECT_STATUSES as readonly string[]).includes(v);
}

/**
 * Настройки из файла. migrate — ссылка на уровень по имени модели (claudeTierRef из core/engines/claude.ts): с ним идут
 * разовые переезды — на уровни (migrateTiers), за ним на роли (migrateRoles), — каждый со своей копией файла рядом, потом
 * одна перезапись; onMigrated получает модель Джарвиса до уровней. Без migrate файл только читается (pages.ts берёт отсюда
 * статусы проектов): роли тогда считаются из прежних полей в памяти.
 * Файл есть, но не прочитан — строгие настройки (SAFE_SETTINGS); onBroken (старт ядра) откладывает копию файла и получает
 * причину словами для владельца. file — подмена боевого файла в проверках.
 */
export function loadSettings(o: { file?: string; migrate?: (model: string) => string | null; onMigrated?: (m: { jarvisFrom: string }) => void; onBroken?: (why: string) => void } = {}): Settings {
  const file = o.file ?? FILE;
  let raw: Record<string, unknown>;
  try {
    const v = readJson(file);
    // Первый запуск: умолчания уже на уровнях моделей, переезжать нечему
    if (v === null) return structuredClone(DEFAULT_SETTINGS);
    if (typeof v !== "object" || Array.isArray(v)) throw new DamagedFile(`${path.basename(file)} повреждён: внутри не настройки`);
    raw = v as Record<string, unknown>;
  } catch (e) {
    const why = (e as Error).message;
    console.error("[settings]", why);
    o.onBroken?.(`${why}. ${setAside(file)}`);
    return structuredClone(SAFE_SETTINGS);
  }
  const moved = o.migrate ? migrateTiers(raw, o.migrate) : null;
  if (moved) backupBeforeTiers(file);
  const old = Object.fromEntries(BEFORE_ROLES.filter((k) => k in raw).map((k) => [k, raw[k]]));
  if (Object.keys(old).length) beforeRoles.set(file, old);
  else beforeRoles.delete(file);
  const toRoles = migrateRoles(raw, BARE_ENGINE);
  if (toRoles && o.migrate) backupOnce(file, "before-roles");
  const s = raw as Partial<Settings>;
  const projectStatus: Settings["projectStatus"] = {};
  if (s.projectStatus && typeof s.projectStatus === "object") {
    for (const [k, v] of Object.entries(s.projectStatus)) {
      if (v === "pinned" || v === "paused" || v === "archived") projectStatus[k] = v;
    }
  }
  const guard = typeof s.limitGuardPct === "number" && Number.isFinite(s.limitGuardPct) ? Math.min(100, Math.max(50, Math.round(s.limitGuardPct))) : DEFAULT_SETTINGS.limitGuardPct;
  const out: Settings = {
    morning: { enabled: typeof s.morning?.enabled === "boolean" ? s.morning.enabled : DEFAULT_SETTINGS.morning.enabled, time: validTime(s.morning?.time) ? s.morning.time : DEFAULT_SETTINGS.morning.time },
    lastMorning: typeof s.lastMorning === "string" ? s.lastMorning : null,
    mainEngine: toRoles?.mainEngine ?? (typeof s.mainEngine === "string" && ENGINE_ID.test(s.mainEngine) ? s.mainEngine : ""),
    roles: toRoles?.roles ?? cleanRoles(raw.roles),
    setupDone: typeof s.setupDone === "boolean" ? s.setupDone : true,
    autonomy: validAutonomy(s.autonomy) ? s.autonomy : DEFAULT_SETTINGS.autonomy,
    limitGuardPct: guard,
    topGuardPct: validGuardPct(s.topGuardPct) ? Math.round(s.topGuardPct) : null,
    consultCap: validConsults(s.consultCap) ? s.consultCap : DEFAULT_SETTINGS.consultCap,
    ...("fableGuardPct" in raw ? { fableGuardPct: validGuardPct(raw.fableGuardPct) ? Math.round(raw.fableGuardPct) : null } : {}),
    ...(typeof s.tiersRev === "number" ? { tiersRev: s.tiersRev } : {}),
    engineGuardPct: validGuardPct(s.engineGuardPct) ? Math.round(s.engineGuardPct) : DEFAULT_SETTINGS.engineGuardPct,
    // Уровень вкладки Джарвиса и прежнее поведение Обычного. В файле до уровней их нет — Обычный берёт
    // фактические прежние autoApprove и trust владельца, файл перепишет первая запись настроек
    jarvisAccess: cleanAccess(raw.jarvisAccess),
    normal: cleanNormal(raw.normal ?? { autoApprove: raw.autoApprove, ...(raw.trust && typeof raw.trust === "object" ? raw.trust : {}) }),
    autoChainLimit: validChainLimit(s.autoChainLimit) ? s.autoChainLimit : DEFAULT_SETTINGS.autoChainLimit,
    projectStatus,
    pinnedSessions: Array.isArray(s.pinnedSessions) ? [...new Set(s.pinnedSessions.filter((id) => typeof id === "string" && /^[\w-]+$/.test(id)))] : [],
    webDomains: cleanDomains(s.webDomains),
    consultants: cleanConsultants(s.consultants),
    browser: cleanBrowser(s.browser),
    engines: cleanEngines(s.engines),
    // В старом файле этих полей нет — действует реестр движка
    engineTiers: cleanEngineTiers(raw.engineTiers),
    engineMinEffort: Object.fromEntries(Object.entries(raw.engineMinEffort ?? {}).filter(([id, v]) => ENGINE_ID.test(id) && ordinaryEffort(v))) as Record<string, string>,
    engineGuards: cleanEngineGuards(raw.engineGuards),
    autoHandoff: cleanAutoHandoff(s.autoHandoff),
    reportWaitMin: validReportWait(s.reportWaitMin) ? s.reportWaitMin : DEFAULT_SETTINGS.reportWaitMin,
    workerTurns: validWorkerTurns(s.workerTurns) ? s.workerTurns : DEFAULT_SETTINGS.workerTurns,
    // В старом файле этих полей нет — действует умолчание, файл не переписывается
    workerCompactK: validWorkerCompact(s.workerCompactK) ? s.workerCompactK : DEFAULT_SETTINGS.workerCompactK,
    leadSuggestions: typeof s.leadSuggestions === "boolean" ? s.leadSuggestions : DEFAULT_SETTINGS.leadSuggestions,
    // В старом файле этого поля нет — действует умолчание
    memFloorGb: validMemFloor(s.memFloorGb) ? s.memFloorGb : DEFAULT_SETTINGS.memFloorGb,
    arsenal: cleanArsenal(raw.arsenal),
    updateCheck: typeof s.updateCheck === "boolean" ? s.updateCheck : DEFAULT_SETTINGS.updateCheck,
    autoCleanup: s.autoCleanup === undefined || s.autoCleanup === true,
    ...cleanFolders(raw),
  };
  if (moved || (toRoles && o.migrate)) {
    // Сбой записи не должен вернуть умолчания: следующее сохранение затёрло бы файл владельца. Переезд тогда живёт
    // в памяти и повторится при следующем старте; заметка Джарвису — только когда файл записан
    try {
      saveSettings(out, file);
      if (moved) o.onMigrated?.(moved);
    } catch (e) {
      console.error("[settings] переезд настроек не записан:", (e as Error).name);
    }
  }
  return out;
}

/** Непрочитанные файлы настроек, копию которых снять не удалось: запись поверх потеряла бы единственный экземпляр. */
const uncopied = new Set<string>();

/** Отложить копию непрочитанного файла настроек. Возвращает исход словами для владельца. */
function setAside(file: string): string {
  try {
    const copy = keepBroken(file);
    uncopied.delete(file);
    return `Прежний файл сохранён рядом: ${copy}`;
  } catch (e) {
    uncopied.add(file);
    return `Скопировать его не удалось (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}): до копии новые настройки не записываются`;
  }
}

/**
 * Записать настройки атомарно (core/files.ts): сбой посреди записи оставляет прежний файл, ошибка уходит вызывающему.
 * Поверх непрочитанного файла — только когда есть его копия.
 */
export function saveSettings(s: Settings, file = FILE) {
  if (uncopied.has(file) && fs.existsSync(file)) {
    const said = setAside(file);
    if (uncopied.has(file)) throw new Error(said);
  }
  writeAtomic(file, JSON.stringify({ ...s, ...beforeRoles.get(file) }, null, 2));
}

export function validTime(t: unknown): t is string {
  return typeof t === "string" && /^([01]\d|2[0-3]):[0-5]\d$/.test(t);
}

/** Пора ли обход: включён, время наступило, сегодня ещё не было и ещё не поздно. */
export function morningDue(s: Pick<Settings, "morning" | "lastMorning">, now = new Date()): boolean {
  if (!s.morning.enabled || s.lastMorning === localDate(now)) return false;
  const [h, m] = s.morning.time.split(":").map(Number) as [number, number];
  const minutes = now.getHours() * 60 + now.getMinutes();
  return minutes >= h * 60 + m && now.getHours() < LATEST_HOUR;
}

export const MORNING_PROMPT = `Утренний обход по расписанию (меня рядом может не быть).
Мне нужна сводка до 8 строк: кто ждёт моего ответа, что зависло, хватит ли недельного лимита до сброса, и одно предложение, чем заняться сегодня — с причиной. Опирайся на свежее: индекс проектов в контексте ядро пересобрало перед обходом, открытые задачи и живое состояние возьми инструментами.
Запуск с правками без меня не начнётся: если он нужен для дела, отправь его — ядро положит его мне карточкой — и назови в сводке. Добавь строку в журнал.`;
