// Реестр настроек: каждая настройка объявлена один раз — раздел, название, пояснение, контрол и откуда берутся варианты.
// Из него рисуются страница настроек (#/settings), поиск по ней и короткая панель в шапке Джарвиса (записи с quick).
//
// Что знает ядро, берётся из его ответа, а не пишется здесь: модели и их мышление, роли, подписки, папки, версии.
// Подписки и роли — по строке на каждую из снимка, поэтому новая программа или роль появляется и в разделе, и в поиске сама.
//
// Поле, которого ядро до этой сборки не присылает, прячется через available, а целый раздел говорит «перезапусти ядро».
// Меняет это только владелец: панель шлёт POST /api/settings, в self_config Джарвиса этих полей нет.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { ModelOption, RoleView, Settings } from "../../lib/types.ts";
import { MORNING_TIMES, updateSettings, type SettingsPatch } from "../../lib/control.ts";
import { href } from "../../lib/router.ts";
import { DEFAULTS, STEPS, steps, type DefaultKey } from "../../lib/settings.ts";
import { useStore } from "../../lib/store.ts";
import type { MenuOption } from "../primitives.tsx";
import { AttachmentsRow } from "../AttachmentsPrefs.tsx";
import { ConsultantsRow } from "../Consultants.tsx";
import { NotifyRow } from "../NotifyPrefs.tsx";
import { RemoteSection } from "./Remote.tsx";
import { FolderList, MemoryFolder } from "./Folders.tsx";
import { AUTONOMY_MENU } from "./jarvis.tsx";
import { LeadRoleBrief, RoleRow, RolesTable } from "./Roles.tsx";
import { reason } from "./save.tsx";
import { SubscriptionCard } from "./Subscriptions.tsx";
import { UpdatesTable } from "./Updates.tsx";

/** Что видит каждая запись: настройки из ядра, модели из его списка, сохранение и узкая ли раскладка. */
export interface SettingsCtx {
  s: Settings;
  models: readonly ModelOption[];
  save: (patch: Partial<SettingsPatch>) => void;
  onSaved?: (s: Settings) => void;
  /** Узкая боковая панель: подписи короче, пояснения прячутся. */
  compact?: boolean;
}

type Text = string | ((c: SettingsCtx) => string);
interface Base {
  /** Показывать ли контрол сейчас. */
  show?: (c: SettingsCtx) => boolean;
}
export type Control =
  | (Base & { kind: "select"; aria: string; value: (c: SettingsCtx) => string; options: (c: SettingsCtx) => MenuOption[]; set: (v: string, c: SettingsCtx) => void; width?: number })
  | (Base & { kind: "switch"; aria: string; on: (c: SettingsCtx) => boolean; set: (on: boolean, c: SettingsCtx) => void })
  /** Список, из которого можно только убрать: пополняется кликом владельца по карточке. */
  | (Base & { kind: "chips"; items: (c: SettingsCtx) => string[]; remove: (item: string, c: SettingsCtx) => void; aria: (item: string) => string; empty: string })
  | (Base & { kind: "note"; text: (c: SettingsCtx) => string | null })
  | (Base & { kind: "link"; text: string; href: string });

export interface SettingDef {
  /** Имя записи; на него ссылаются справочники docs/boundaries. */
  id: string;
  section: SectionId;
  /** Место в короткой панели в шапке Джарвиса (1 — первая строка); без поля — только на странице настроек. */
  quick?: number;
  label: Text;
  /** Что делает настройка и чем стоит: видно под названием, в короткой панели — подсказкой. */
  about?: string;
  /** Слова для поиска, которых нет в названии и пояснении. */
  words?: string;
  /** Поля с умолчанием: по ним видно, что настройка изменена, и их возвращает «Вернуть». base — умолчание словами. */
  keys?: readonly DefaultKey[];
  base?: string;
  /** Настройка работает только у этой программы (id): выключена она — строка говорит, что сейчас ничего не изменит. */
  onlyOn?: string;
  /** Ядро присылает поле (ядро до этой сборки — нет, тогда строки нет). */
  available?: (c: SettingsCtx) => boolean;
  controls?: Control[];
  /** Своя разметка под названием вместо контролов. */
  body?: (c: SettingsCtx) => ReactNode;
  /** Строка рисует себя целиком сама. */
  render?: (c: SettingsCtx) => ReactNode;
}

export interface Section {
  id: string;
  title: string;
  about: string;
  words?: string;
  /** Раздел, у которого строки связаны между собой, рисует себя сам; в поиске его строки стоят по одной. */
  body?: (c: SettingsCtx) => ReactNode;
}

const tok = (n: number) => `${Math.round(n / 1000)} тыс.`;
/** Название своего лимита старшей модели — из списка моделей ядра. */
const topName = (c: SettingsCtx) => c.models.find((m) => m.ref && m.tier === "top")?.ownLimit ?? "старшей модели";

function Subscriptions({ c }: { c: SettingsCtx }) {
  const list = c.s.engineList ?? [];
  if (!list.length) return <p className="set-calm">Перезапусти ядро, чтобы увидеть подписки.</p>;
  return (
    <>
      <div className="sub-list">
        {list.map((e) => (
          <SubscriptionCard key={e.id} e={e} c={c} />
        ))}
      </div>
      <p className="set-calm">
        Пройти настройку по шагам? <a href={href.setup()}>Открыть первый запуск</a>
      </p>
    </>
  );
}

export const SECTIONS = [
  { id: "subscriptions", title: "Подписки", about: "Чем Jarvis работает. Хватает одной готовой подписки.", words: "вход войти установить тариф версия лимит аккаунт", body: (c) => <Subscriptions c={c} /> },
  { id: "roles", title: "Кто на чём работает", about: "Модель и мышление для каждого дела. «Авто» — основная подписка и уровень, который подходит работе.", words: "роли модель мышление запасные резерв", body: (c) => <RolesTable c={c} /> },
  { id: "jarvis", title: "Джарвис", about: "Что он делает сам, а о чём спрашивает." },
  { id: "workers", title: "Исполнители", about: "Сколько они работают без остановки и когда зовут старшую модель." },
  { id: "projects", title: "Проекты и память", about: "Где лежат твои проекты, память Джарвиса и вложения." },
  { id: "tools", title: "Инструменты", about: "Браузер, сайты и внешние советчики." },
  { id: "updates", title: "Обновления", about: "Версии программ, на которых всё работает. Сам Jarvis ничего не ставит." },
  { id: "remote", title: "Доступ издалека", about: "Jarvis с телефона и других устройств, когда ты не дома.", words: "телефон удалённый пароль отпечаток", body: () => <RemoteSection /> },
  { id: "notify", title: "Уведомления", about: "Когда панель не перед глазами." },
] as const satisfies readonly Section[];
export type SectionId = (typeof SECTIONS)[number]["id"];

export const SETTINGS: SettingDef[] = [
  // Короткая панель: роль Джарвиса и ссылка на все роли. На странице это таблица ролей, поэтому здесь её строки нет
  { id: "leadRole", section: "roles", quick: 1, label: "Джарвис", render: (c) => <LeadRoleBrief c={c} compact={c.compact} /> },

  // ---------- Джарвис ----------
  {
    id: "autonomy",
    section: "jarvis",
    label: "Самостоятельность",
    about: "Какие запуски Джарвис начинает сам, а какие ждут твоего клика. Понизить её он может сам, повысить — только ты.",
    words: "автономность разрешения",
    keys: ["autonomy"],
    base: AUTONOMY_MENU.find((m) => m.value === DEFAULTS.autonomy)?.label,
    controls: [{ kind: "select", aria: "Самостоятельность Джарвиса", width: 296, value: (c) => c.s.autonomy, options: () => AUTONOMY_MENU, set: (v, c) => c.save({ autonomy: v as Settings["autonomy"] }) }],
  },
  {
    id: "access",
    section: "jarvis",
    label: "Уровень допуска",
    about: "Какие команды идут без вопроса. Меняется рядом с полем ввода: у каждого разговора он свой.",
    words: "турбо разрешения команды безопасность",
    controls: [{ kind: "link", text: "Открыть разговор с Джарвисом", href: href.jarvis() }],
  },
  {
    id: "chainLimit",
    section: "jarvis",
    label: "Цепочка без тебя",
    about: "Сколько раз подряд Джарвис сам запускает исполнителей по их отчётам, пока ты не ответишь.",
    words: "автозапуск подряд предел",
    keys: ["autoChainLimit"],
    base: String(DEFAULTS.autoChainLimit),
    available: (c) => c.s.autoChainLimit !== undefined,
    controls: [
      {
        kind: "select",
        aria: "Запусков подряд без твоего ответа",
        width: 220,
        value: (c) => String(c.s.autoChainLimit),
        options: (c) => steps(STEPS.chain, c.s.autoChainLimit).map((n) => ({ value: String(n), label: n ? `до ${n} подряд` : "каждый раз ждать меня" })),
        set: (v, c) => c.save({ autoChainLimit: Number(v) }),
      },
    ],
  },
  {
    id: "morning",
    section: "jarvis",
    quick: 4,
    label: (c) => (c.compact ? "Обход" : "Утренний обход"),
    about: "Каждый день в это время Джарвис собирает сводку: кто ждёт, что зависло. Идёт, пока Jarvis запущен, и тратит лимит как обычный ответ.",
    words: "расписание время сводка",
    keys: ["morning"],
    base: `каждый день в ${DEFAULTS.morning.time}`,
    controls: [
      { kind: "switch", aria: "Утренний обход", on: (c) => c.s.morning.enabled, set: (enabled, c) => c.save({ morning: { enabled } }) },
      {
        kind: "select",
        aria: "Время утреннего обхода",
        width: 150,
        value: (c) => c.s.morning.time,
        options: (c) => (MORNING_TIMES.includes(c.s.morning.time as (typeof MORNING_TIMES)[number]) ? [...MORNING_TIMES] : [c.s.morning.time, ...MORNING_TIMES]).map((t) => ({ value: t, label: t })),
        set: (time, c) => c.save({ morning: { time } }),
      },
      // Почему обход ждёт (программа выключена) — словами ядра, первой частью до двоеточия
      { kind: "note", text: (c) => (c.s.morningWait ? c.s.morningWait.split(":")[0]! : c.s.lastMorning ? `был ${c.s.lastMorning.slice(5).split("-").reverse().join(".")}` : "ещё не было") },
    ],
  },
  {
    id: "autoHandoff",
    section: "jarvis",
    label: "Автопересменка",
    about: "Пауза дольше 55 минут, а разговор уже большой — с твоим следующим сообщением Jarvis начнёт новый и перенесёт в него последние реплики, исполнителей и список «Жду». Перечитывать старый разговор целиком дороже всего.",
    words: "контекст новый разговор память токены",
    keys: ["autoHandoff"],
    base: `от ${tok(DEFAULTS.autoHandoff.minCtx)} токенов, подсказка от ${tok(DEFAULTS.autoHandoff.heavyCtx)}`,
    available: (c) => !!c.s.autoHandoff,
    controls: [
      { kind: "switch", aria: "Автопересменка", on: (c) => !!c.s.autoHandoff?.enabled, set: (enabled, c) => c.save({ autoHandoff: { enabled } }) },
      {
        kind: "select",
        aria: "С какого размера разговора делать пересменку",
        width: 260,
        value: (c) => String(c.s.autoHandoff?.minCtx),
        options: (c) => steps(STEPS.handoffCtx, c.s.autoHandoff?.minCtx).map((n) => ({ value: String(n), label: `если разговор от ${tok(n)} токенов` })),
        set: (v, c) => c.save({ autoHandoff: { minCtx: Number(v) } }),
      },
      {
        kind: "select",
        aria: "С какого размера подсказывать, что пересменка сейчас дешёвая",
        width: 260,
        show: (c) => c.s.autoHandoff?.heavyCtx !== undefined,
        value: (c) => String(c.s.autoHandoff?.heavyCtx),
        options: (c) => steps(STEPS.heavyCtx, c.s.autoHandoff?.heavyCtx).map((n) => ({ value: String(n), label: n ? `подсказать от ${tok(n)}` : "не подсказывать", hint: "строка над полем ввода, модель сама не зовётся" })),
        set: (v, c) => c.save({ autoHandoff: { heavyCtx: Number(v) } }),
      },
    ],
  },
  {
    id: "leadSuggestions",
    section: "jarvis",
    label: "Подсказка следующей реплики",
    about: "Под ответом — готовая реплика, которую можно отправить кликом. Её пишет модель отдельным запросом после каждого ответа, поэтому лимит уходит быстрее. Действует со следующего разговора.",
    keys: ["leadSuggestions"],
    base: "выключена",
    onlyOn: "claude",
    available: (c) => c.s.leadSuggestions !== undefined,
    controls: [{ kind: "switch", aria: "Подсказка следующей реплики", on: (c) => c.s.leadSuggestions === true, set: (on, c) => c.save({ leadSuggestions: on }) }],
  },

  // ---------- Исполнители ----------
  {
    id: "workerTurns",
    section: "workers",
    label: "Шагов без остановки",
    about: "Дошёл до предела, а работа продвигается — исполнитель продолжит сам, до трёх раз подряд. Ходит по кругу — остановится и напишет, что сделано и что осталось. Действует со следующего запуска.",
    words: "предел лимит ходы разведка план",
    keys: ["workerTurns"],
    base: String(DEFAULTS.workerTurns),
    available: (c) => c.s.workerTurns !== undefined,
    controls: [
      {
        kind: "select",
        aria: "Предел шагов исполнителя",
        width: 300,
        value: (c) => String(c.s.workerTurns),
        options: (c) => steps(STEPS.workerTurns, c.s.workerTurns).map((m) => ({ value: String(m), label: `${m} шагов`, hint: `разведке — ${Math.round(m / 6)}, плану — ${Math.round((m * 7) / 30)}` })),
        set: (v, c) => c.save({ workerTurns: Number(v) }),
      },
    ],
  },
  {
    id: "workerCompact",
    section: "workers",
    label: "Сжатие длинной работы",
    about: "Каждый шаг перечитывает весь разговор исполнителя. Дорос до порога — разговор сжимается в сводку: шаги дешевле, но детали он помнит хуже.",
    words: "контекст токены память",
    keys: ["workerCompactK"],
    base: `после ${DEFAULTS.workerCompactK} тыс. токенов`,
    onlyOn: "claude",
    available: (c) => c.s.workerCompactK !== undefined,
    controls: [
      {
        kind: "select",
        aria: "Сжимать разговор исполнителя после",
        width: 260,
        value: (c) => String(c.s.workerCompactK),
        options: (c) => steps(STEPS.compactK, c.s.workerCompactK).map((k) => ({ value: String(k), label: k ? `после ${k} тыс. токенов` : "как решит программа" })),
        set: (v, c) => c.save({ workerCompactK: Number(v) }),
      },
    ],
  },
  {
    id: "consultCap",
    section: "workers",
    label: "Советы старшей модели",
    about: "Сколько раз за одну задачу исполнитель может спросить старшую модель на трудной развилке.",
    words: "консультации консультант расход",
    keys: ["consultCap"],
    base: String(DEFAULTS.consultCap),
    onlyOn: "claude",
    available: (c) => c.s.consultCap !== undefined,
    controls: [
      {
        kind: "select",
        aria: "Советов старшей модели на задачу",
        width: 220,
        value: (c) => String(c.s.consultCap),
        options: (c) => steps(STEPS.consults, c.s.consultCap).map((n) => ({ value: String(n), label: n ? `до ${n} на задачу` : "не спрашивать" })),
        set: (v, c) => c.save({ consultCap: Number(v) }),
      },
    ],
  },
  {
    id: "topModel",
    section: "workers",
    quick: 3,
    label: "Порог старшей модели",
    about: "У старшей модели свой недельный лимит, и кончается он раньше общего. Выше порога исполнители её не спрашивают, а запуск на ней, который начинает сам Джарвис, ждёт твоего клика. Твои запуски порог не ограничивает.",
    words: "лимит расход консультации",
    keys: ["topGuardPct"],
    base: `${DEFAULTS.topGuardPct}%`,
    onlyOn: "claude",
    controls: [
      {
        kind: "select",
        aria: "Порог своего лимита старшей модели",
        width: 280,
        value: (c) => (c.s.topGuardPct == null ? "" : String(c.s.topGuardPct)),
        options: (c) => [{ value: "", label: `${c.s.limitGuardPct}% — как общий` }, ...steps(STEPS.guard, c.s.topGuardPct).map((n) => ({ value: String(n), label: `${n}% лимита ${topName(c)}` }))],
        set: (v, c) => c.save({ topGuardPct: v === "" ? null : Number(v) }),
      },
    ],
  },
  {
    id: "reportWait",
    section: "workers",
    label: "Отчёты пачкой",
    about: "Каждый отчёт начинает отдельный ответ Джарвиса, и весь разговор читается заново. С ожиданием отчёты исполнителей, которые работают рядом, приходят вместе. Сбой и вопрос к тебе приходят сразу.",
    words: "ожидание пачка расход",
    keys: ["reportWaitMin"],
    base: "каждый сразу",
    available: (c) => c.s.reportWaitMin !== undefined,
    controls: [
      {
        kind: "select",
        aria: "Ожидание пачки отчётов",
        width: 260,
        value: (c) => String(c.s.reportWaitMin),
        options: (c) => steps(STEPS.reportWait, c.s.reportWaitMin).map((m) => ({ value: String(m), label: m ? `ждать остальных до ${m} мин` : "каждый сразу" })),
        set: (v, c) => c.save({ reportWaitMin: Number(v) }),
      },
    ],
  },
  {
    id: "memFloor",
    section: "workers",
    label: "Свободная память компьютера",
    about: "Свободно меньше порога — новый исполнитель ждёт и стартует сам, когда память освободится. Числа исполнителей это не ограничивает.",
    words: "оперативная гб старт очередь",
    keys: ["memFloorGb"],
    base: `${DEFAULTS.memFloorGb} ГБ`,
    available: (c) => c.s.memFloorGb !== undefined,
    controls: [
      {
        kind: "select",
        aria: "Порог свободной памяти для старта исполнителя",
        width: 280,
        value: (c) => String(c.s.memFloorGb),
        options: (c) => steps(STEPS.memFloor, c.s.memFloorGb).map((g) => ({ value: String(g), label: g ? `ждать, если меньше ${g} ГБ` : "не ждать" })),
        set: (v, c) => c.save({ memFloorGb: Number(v) }),
      },
    ],
  },

  // ---------- Проекты и память ----------
  { id: "projectRoots", section: "projects", label: "Папки с проектами", about: "Каждая папка внутри них — отдельный проект.", words: "путь каталог документы добавить", body: (c) => <FolderList kind="roots" onSaved={c.onSaved} /> },
  { id: "projectDirs", section: "projects", label: "Отдельные проекты", about: "Проекты, которые лежат в других местах: каждая папка — один проект.", words: "путь каталог добавить", body: (c) => <FolderList kind="dirs" onSaved={c.onSaved} /> },
  {
    id: "autoCleanup", section: "projects", label: "Автоуборка",
    about: "Во временной папке законченного запуска через сутки удаляются кэши и зависимости, через неделю — картинки, видео, 3D-модели, G-code и сборки. Код, тексты и PDF остаются. Влитая рабочая копия без своих правок удаляется через двое суток, ветка остаётся.",
    words: "место диск Temp файлы копии git", keys: ["autoCleanup"], base: "включено",
    available: (c) => c.s.autoCleanup !== undefined,
    controls: [
      { kind: "switch", aria: "Автоуборка", on: (c) => !!c.s.autoCleanup, set: (autoCleanup, c) => c.save({ autoCleanup }) },
      { kind: "note", text: (c) => c.s.cleanupSummary ?? (c.s.autoCleanup ? "Ещё не запускалась" : null) },
    ],
  },
  { id: "memoryDir", section: "projects", label: "Папка памяти", about: "Здесь Джарвис хранит заметки о проектах и задачах. Новая папка начинает работать после перезапуска ядра.", words: "путь заметки каталог", body: (c) => <MemoryFolder s={c.s} onSaved={c.onSaved} /> },
  { id: "attachments", section: "projects", label: "Вложения", about: "Копии файлов и картинок из твоих сообщений.", words: "место диск очистить файлы", body: () => <AttachmentsRow /> },

  // ---------- Инструменты ----------
  {
    id: "browser",
    section: "tools",
    label: "Браузер у агентов",
    about: "Агенты работают в отдельном профиле Chrome с твоими входами: открывают сайты без вопроса, читают, кликают, заполняют. Отправка файла с диска ждёт твоего клика. Панель Jarvis им закрыта.",
    words: "chrome сайты интернет",
    keys: ["browser"],
    base: "выключен",
    available: (c) => !!c.s.browser,
    controls: [{ kind: "switch", aria: "Браузер у агентов", on: (c) => !!c.s.browser?.on, set: (on, c) => c.save({ browser: { on } }) }],
  },
  {
    id: "webDomains",
    section: "tools",
    label: "Сайты без вопроса",
    about: "Страницы этих сайтов Джарвис открывает сразу. Новый сайт попадает сюда после твоего клика по карточке в разговоре.",
    words: "доверенные домены интернет страницы",
    controls: [
      {
        kind: "chips",
        empty: "пока нет",
        items: (c) => c.s.webDomains ?? [],
        aria: (d) => `Убрать сайт ${d}: перед следующей страницей Джарвис спросит снова`,
        remove: (d, c) => c.save({ webDomains: (c.s.webDomains ?? []).filter((x) => x !== d) }),
      },
    ],
  },
  { id: "consultants", section: "tools", label: "Второе мнение", about: "Внешние модели, которых Джарвис спрашивает на трудной развилке. Вопрос и контекст уходят стороннему сервису, поэтому включить их можешь только ты.", words: "консультанты советчики внешние", available: (c) => !!c.s.consultantList?.length, body: (c) => <ConsultantsRow settings={c.s} save={c.save} onSaved={c.onSaved} /> },
  { id: "arsenal", section: "tools", label: "Навыки и подключения", about: "Что умеют агенты: навыки, подключённые сервисы и плагины.", words: "арсенал скиллы mcp плагины", controls: [{ kind: "link", text: "Открыть «Арсенал»", href: href.arsenal() }] },

  // ---------- Обновления ----------
  { id: "updates", section: "updates", label: "Версии программ", words: "обновить новая версия проверить изменения возможности модели уровни скорости поручить", render: () => <UpdatesTable /> },
  {
    id: "updateCheck",
    section: "updates",
    label: "Проверять раз в день",
    about: "Jarvis сверяет версии с официальными страницами программ и говорит, если вышла новая. О тебе при этом ничего не передаётся.",
    words: "обновления версии",
    keys: ["updateCheck"],
    base: "включено",
    available: (c) => c.s.updateCheck !== undefined,
    controls: [{ kind: "switch", aria: "Проверять обновления раз в день", on: (c) => c.s.updateCheck !== false, set: (updateCheck, c) => c.save({ updateCheck }) }],
  },

  // ---------- Доступ издалека ----------
  // Раздел рисует себя сам (Remote.tsx), строка нужна поиску
  { id: "remote", section: "remote", label: "Доступ издалека", about: "Открыть панель с телефона, подключить или отключить устройство, пароль и коды, журнал входов.", words: "телефон удалённый устройство пароль qr код отпечаток face id выйти везде журнал адрес сервер", controls: [{ kind: "link", text: "Открыть раздел", href: href.settings("remote") }] },

  // ---------- Уведомления ----------
  {
    id: "notify",
    section: "notify",
    label: "Уведомления на этом устройстве",
    about: "В тексте — что случилось и у какого проекта, без содержания разговора. На других устройствах настройка своя; звук и тишину задаёт сама система. О входе нового устройства говорим всегда.",
    words: "windows телефон push звук браузер вкладка галочки",
    body: () => <NotifyRow />,
  },
];

/** Все строки страницы: подписки и роли из снимка и записи реестра. По этому списку идёт поиск. */
export function allSettings(s: Settings, roles: readonly RoleView[] | undefined, names: Record<string, string>): SettingDef[] {
  return [
    ...(s.engineList ?? []).map((e): SettingDef => ({ id: `engine-${e.id}`, section: "subscriptions", label: names[e.id] ?? e.title, about: `${e.title} ${e.about}`, words: "подписка вход тариф лимит порог основная", render: (c) => <SubscriptionCard e={e} c={c} /> })),
    ...(roles ?? []).map((r): SettingDef => ({ id: `role-${r.id}`, section: "roles", label: r.title, about: r.about, words: "роль модель мышление запасные", render: (c) => <RoleRow r={r} c={c} /> })),
    ...SETTINGS.filter((d) => d.id !== "leadRole"),
  ];
}

/**
 * Настройки: из снимка ядра, а пока снимка нет — разовый запрос /api/settings. Ответ на сохранение кладётся локально:
 * снимок с новым значением придёт следом. error — запрос не удался, retry спрашивает снова.
 */
export function useJarvisSettings() {
  const snap = useStore((s) => s.snap?.settings ?? null);
  const [local, setLocal] = useState<Settings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setError(null);
    try {
      const r = await fetch("/api/settings");
      const j = (await r.json().catch(() => ({}))) as Settings & { error?: string };
      if (!r.ok) throw new Error(j.error ?? `ошибка ${r.status}`);
      setLocal(j);
    } catch (e) {
      setError(reason(e));
    }
  }, []);
  useEffect(() => {
    if (!snap) void load();
  }, [snap, load]);
  return { settings: snap ?? local, setLocal, error: snap ? null : error, retry: () => void load() };
}

/** Сохранение короткой панели: ошибку покажет act(), удачный ответ уходит в onSaved. На странице отвечает сама строка. */
export const saver = (onSaved?: (s: Settings) => void) => (patch: Partial<SettingsPatch>) => void updateSettings(patch).then((r) => r && onSaved?.(r));
