// Уровни допуска исполнителей: Обычный, Авто, Турбо. Один реестр на ядро и панель (панель читает его напрямую, поэтому
// здесь нет импортов node). Уровень ставит владелец вкладке ведущего рядом с моделью (POST /api/leads/:id, поле access):
// у Джарвиса он лежит в настройках (Settings.jarvisAccess в core/schedule.ts), у помощника — в его профиле (leads.json).
// Ни self_config, ни инструменты ведущего и исполнителя этого поля не знают: модель свой уровень не поднимает.
// Что пропускает каждый уровень, решает таблица TIERS в core/policy.ts; правила — docs/boundaries/commands.md.

export interface AccessLevel {
  /** Подпись в выборе рядом с моделью. */
  label: string;
  /** Подсказка: что пойдёт без карточки и что останется карточкой. */
  tip: string;
}

export const ACCESS = {
  normal: {
    label: "Обычный",
    tip: "Как раньше: карточка на push, деплой, серверы, удаление вне своих папок, чтение вне проекта и всё, что программа сама не одобрила.",
  },
  auto: {
    label: "Авто",
    tip: "Карточка только на опасное и необратимое: push и деплой, действия на серверах, удаление вне рабочих копий git, GitHub от твоего имени, база, ядро Jarvis. Остальное идёт само, строкой в ленте запуска.",
  },
  turbo: {
    label: "Турбо",
    tip: "Исполнители не спрашивают ни о чём: push, деплой, серверы, удаление. Молча держатся три предохранителя: ссылки на папки снимаются перед удалением, ключи из хранилища не читаются, настройки Jarvis не меняются.",
  },
} as const satisfies Record<string, AccessLevel>;

export type Access = keyof typeof ACCESS;
export const ACCESS_KEYS = Object.keys(ACCESS) as Access[];
export const ACCESS_DEFAULT: Access = "normal";

export const isAccess = (v: unknown): v is Access => typeof v === "string" && (ACCESS_KEYS as string[]).includes(v);
/** Уровень из файла: неизвестное и пустое — Обычный. */
export const cleanAccess = (v: unknown): Access => (isAccess(v) ? v : ACCESS_DEFAULT);

/**
 * Обычный уровень — ровно прежнее поведение при настройках владельца до уровней: автоодобрение безопасных команд
 * и доверенные категории «изменения на серверах» и «удаление в папках проектов». Ядро снимает их значения из прежних
 * полей settings.json при первом чтении (core/schedule.ts) и дальше хранит здесь; в панели они не меняются — вместо
 * них владелец выбирает уровень. По умолчанию — как было у нового владельца: автоодобрение включено, доверия нет.
 * База действует только на Обычном: Авто и Турбо её не читают, их поведение задаёт таблица уровней (core/policy.ts).
 */
export interface NormalBase {
  autoApprove: boolean;
  servers: boolean;
  projectDeletes: boolean;
}
export const NORMAL_DEFAULT: NormalBase = { autoApprove: true, servers: false, projectDeletes: false };

/** Из файла: только true/false, остальное — по умолчанию. */
export function cleanNormal(v: unknown): NormalBase {
  const s = v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const pick = (k: keyof NormalBase) => (typeof s[k] === "boolean" ? (s[k] as boolean) : NORMAL_DEFAULT[k]);
  return { autoApprove: pick("autoApprove"), servers: pick("servers"), projectDeletes: pick("projectDeletes") };
}
