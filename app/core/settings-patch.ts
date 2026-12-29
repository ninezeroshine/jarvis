// Правка настроек одним запросом (панель владельца и инструмент Джарвиса self_config): проверка на копии целиком.
// Порядок (commitPatch): спросить всё, чего надо ждать (список моделей, готовность движков); проверить правку на копии;
// записать копию на диск; подменить ею живые настройки. От проверки до подмены нет ни одного ожидания: копия снята с
// живых настроек, и любая правка, прошедшая за время ожидания, пропала бы под ней. Отказ любого поля — исключение с
// code 400 до записи: память, диск, очередь и процессы прежние. Последствия записанной правки — applySettings.
import type { Control, SettingsPatch } from "./control.ts";
import type { Consultants } from "./consult.ts";
import { quietly } from "./background.ts";
import { fail } from "./errors.ts";
import { ordinaryEffort } from "./effort.ts";
import { makeMemory, planFolders } from "./folders.ts";
import { patchAutoHandoff } from "./handoff.ts";
import { ACCESS_KEYS, isAccess } from "./access.ts";
import { MEM_FLOOR_MAX, validMemFloor } from "./machine.ts";
import { sameLead } from "./role-desk.ts";
import { AUTO_CHAIN_MAX, CONSULT_CAP_MAX, CONSULTS_MAX, REPORT_WAIT_MAX, WORKER_COMPACT_MAX, WORKER_COMPACT_MIN, WORKER_TURNS_MAX, WORKER_TURNS_MIN, cleanDomains, cleanNames, saveSettings, validAutonomy, validChainLimit, validConsultCap, validConsults, validGuardPct, validReportWait, validTime, validWorkerCompact, validWorkerTurns, type ConsultantPrefs, type Settings } from "./schedule.ts";

/** Что ядро умеет проверить о моделях и движках: это методы Control. */
export type PatchHost = Pick<Control, "models" | "planRoles" | "engineProblem" | "engineList" | "engineDefaultOn" | "hasEngine" | "engineTiersProblem">;

/** Последствия правки: что сделать после записи настроек. Пусто — только запись. */
export interface SettingsEffects {
  /** Джарвис теперь идёт на другой модели — из-за роли, основной подписки или выключателя программы: живому разговору. */
  leadModel?: true;
  /** Сменилось мышление Джарвиса (в том числе сброс к «авто» после смены модели): живому разговору. */
  leadEffort?: true;
  /** Сменился срок пачки отчётов: ждущие отчёты сверяются с ним сразу. */
  reportWait?: true;
  /** Сменился порог памяти: ждущие старта сверяются с ним сразу. */
  memFloor?: true;
  /** Сменился выключатель браузера: живые процессы, которым он положен, поднимутся заново. */
  browser?: true;
  /** Включённые этой правкой движки: прогреть список моделей и лимит. */
  enginesOn: string[];
  /** Менялись движки: обновить список моделей и лимиты. */
  engines?: true;
  /** Сменились выключатели «Арсенала»: пересобрать его карточки. */
  arsenal?: true;
  /** Сменились папки проектов: пересобрать список. Папка памяти действует после перезапуска ядра. */
  folders?: true;
}

type PatchConsultants = Pick<Consultants, "has" | "hasEffort" | "canDraft">;

/**
 * Поля правки и как их меняют издалека: proof — с отпечатком, free — без него. Правка настройки переживает отзыв телефона,
 * поэтому свободно только то, что не меняет прав агентов, трат и папок. Тип требует назвать каждое поле: новое поле
 * SettingsPatch без строки здесь не собирается, а не теряется молча.
 */
const FIELDS: Record<keyof SettingsPatch, "proof" | "free"> = {
  setupDone: "free", leadSuggestions: "free", reportWaitMin: "free", memFloorGb: "free", updateCheck: "free",
  morning: "proof", autonomy: "proof", jarvisAccess: "proof", mainEngine: "proof", roles: "proof", rolesPreset: "proof",
  limitGuardPct: "proof", topGuardPct: "proof", consultCap: "proof", engineGuardPct: "proof", autoChainLimit: "proof",
  webDomains: "proof", consultants: "proof", browser: "proof", arsenal: "proof",
  engines: "proof", engineTiers: "proof", engineGuards: "proof", engineMinEffort: "proof",
  autoHandoff: "proof", workerTurns: "proof", workerCompactK: "proof", autoCleanup: "proof",
  memoryDir: "proof", projectRoots: "proof", projectDirs: "proof",
};

/** Нужен ли издалека отпечаток на эту правку. Незнакомое поле судится строго. */
export const patchNeedsProof = (b: Record<string, unknown>): boolean =>
  Object.keys(b).some((k) => !Object.hasOwn(FIELDS, k) || FIELDS[k as keyof SettingsPatch] !== "free");

/** Записать поля настроек: сначала диск, потом память. Сбой записи — исключение с code 500, живые настройки прежние. */
export function storeSettings(live: Settings, patch: Partial<Settings>, save: (s: Settings) => void = saveSettings): void {
  try {
    save({ ...live, ...patch });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    throw fail(`Настройки не записаны на диск (${code ?? (e as Error).message}): ничего не изменилось`, 500);
  }
  Object.assign(live, patch);
}

/** Проверить правку и записать её. Возвращает прежние настройки, новые и последствия, которые применяет вызывающий. */
export async function commitPatch(
  live: Settings, b: SettingsPatch, host: PatchHost, consultants: PatchConsultants, save?: (s: Settings) => void,
): Promise<{ previous: Settings; next: Settings; effects: SettingsEffects }> {
  const engineProblems = await patchFacts(b, host);
  const previous = { ...live };
  const plan = planSettings(live, b, host, consultants, engineProblems);
  if (plan.next.memoryDir && plan.next.memoryDir !== live.memoryDir) makeMemory(plan.next.memoryDir);
  storeSettings(live, plan.next, save);
  return { previous, ...plan };
}

/** Что трогают последствия правки: живой разговор Джарвиса, очередь, процессы, лимиты и карточки панели. */
export interface ApplyDeps {
  settings: Settings;
  control: PatchHost & Pick<Control, "syncJarvisModel" | "syncJarvisEffort" | "reportWaitChanged" | "machineTick" | "browserChanged" | "warmEngine" | "rolesChanged">;
  consultants: PatchConsultants;
  /** Перечитать лимиты; engine — ещё и спросить программу, которую владелец только что включил. */
  limits: (engine?: string) => Promise<unknown>;
  /** Пересобрать карточки «Арсенала». */
  arsenal: () => Promise<unknown>;
  /** Список папок действует сразу: полный обход, и панель перечитывает снимок — в нём состояние каждой папки. */
  folders: () => Promise<unknown>;
  /** Настройки сменились: сказать панели. */
  changed: () => void;
  save?: (s: Settings) => void;
}

/** Правка настроек целиком — из панели и из инструмента Джарвиса self_config: проверка, запись, последствия. */
export async function applySettings(d: ApplyDeps, b: SettingsPatch): Promise<Settings> {
  const { settings, control } = d;
  const { previous, next, effects: fx } = await commitPatch(settings, b, control, d.consultants, d.save);
  let rejectedModel: unknown;
  // Сначала списки только что включённых программ: Джарвис мог перейти на одну из них, а без списка её моделей не узнать.
  // Список — у самой программы; по клику владельца ядро дожидается его, чтобы модели появились в панели сразу. Программы
  // спрашиваются вместе: молчащая не складывает своё ожидание с чужим. Опоздавший список — ещё одно событие настроек
  await Promise.all(fx.enginesOn.map((id) => control.warmEngine(id, d.changed).catch(() => undefined)));
  if (fx.leadModel) {
    try {
      await control.syncJarvisModel();
    } catch (e) {
      // Программа могла отклонить смену живой модели. Не перезаписываем более поздний выбор другой вкладки.
      if (sameLead(settings, next)) {
        const back = { mainEngine: previous.mainEngine, roles: { ...settings.roles, lead: previous.roles.lead } };
        try {
          storeSettings(settings, back, d.save);
        } catch (err) {
          // Живой разговор остался на прежней модели, поэтому и память возвращается к ней; диск догонит следующая запись
          Object.assign(settings, back);
          console.error("[settings]", (err as Error).message);
        }
      }
      // Остальные сохранённые поля той же правки по-прежнему требуют обновления очереди, браузера и движков
      // Выбор Джарвиса эта правка не трогала — программу ему сменил выключатель, и он сохранён. Отказ тут значит «следующая ещё не
      // назвала моделей»: причину показывают вкладка и таблица ролей, а разговор переедет со следующей репликой
      if (!sameLead(previous, next)) rejectedModel = e;
    }
  }
  if (!rejectedModel && fx.leadEffort) await control.syncJarvisEffort();
  if (fx.reportWait) control.reportWaitChanged();
  if (fx.memFloor) void quietly("machine", () => control.machineTick());
  if (fx.browser) control.browserChanged();
  if (fx.folders) await d.folders();
  // Лимит подписки программы — вслед за включением, в фоне
  for (const id of fx.enginesOn) void d.limits(id).catch(() => undefined);
  // Общий список после включения уже пересобран (warmEngine), а молчащую программу второй раз не ждут
  if ((fx.engines || b.engineMinEffort) && !fx.enginesOn.length) await control.models().catch(() => undefined);
  // Список программ в карточках «Арсенала» тоже зависит от выключателей движков
  if (fx.arsenal || fx.engines) await d.arsenal().catch(() => undefined);
  // Снимок лимитов несёт включённые программы и пороги: после любой правки настроек он пересобирается (без перемен не уходит)
  void d.limits().catch(() => undefined);
  d.changed();
  // Роли зависят от выбора владельца, основной подписки, выключателей и порогов; событие уходит, только если что-то сменилось
  void control.rolesChanged();
  if (rejectedModel) throw rejectedModel;
  return settings;
}

/** Всё, чего проверке правки надо ждать. Возвращает готовность движков из правки: id → чего не хватает. */
export async function patchFacts(b: SettingsPatch, host: PatchHost): Promise<Map<string, string | null>> {
  if (b.roles !== undefined || b.rolesPreset !== undefined || b.mainEngine !== undefined) await host.models();
  const problems = new Map<string, string | null>();
  for (const id of Object.keys(b.engines ?? {})) problems.set(id, await host.engineProblem(id));
  return problems;
}

/**
 * Проверить правку b на копии settings. Исключение с code 400 — отказ, ничего не тронуто; settings не меняется. Правка из
 * панели приходит телом запроса как есть, поэтому тип b — намерение: форма каждого поля проверяется здесь же.
 */
export function planSettings(settings: Settings, b: SettingsPatch, host: PatchHost, consultants: PatchConsultants, engineProblems: Map<string, string | null>): { next: Settings; effects: SettingsEffects } {
  const extra = Object.keys(b).find((k) => !Object.hasOwn(FIELDS, k));
  if (extra !== undefined) throw fail(`Неизвестное поле настроек: ${extra.slice(0, 40)}`);
  const next = structuredClone(settings);
  const fx: SettingsEffects = { enginesOn: [] };
  if (b.morning !== undefined) {
    if (!b.morning || typeof b.morning !== "object" || Array.isArray(b.morning)) throw fail("Утренний обход — объект: enabled, time");
    if (b.morning.time !== undefined) {
      if (!validTime(b.morning.time)) throw fail("Время в формате ЧЧ:ММ");
      next.morning.time = b.morning.time;
    }
    if (b.morning.enabled !== undefined) {
      if (typeof b.morning.enabled !== "boolean") throw fail("Утренний обход — вкл или выкл");
      next.morning.enabled = b.morning.enabled;
    }
  }
  if (b.setupDone !== undefined) {
    if (typeof b.setupDone !== "boolean") throw fail("Первый запуск — пройден или нет");
    next.setupDone = b.setupDone;
  }
  if (b.autonomy !== undefined) {
    if (!validAutonomy(b.autonomy)) throw fail("Недопустимый режим автономности");
    next.autonomy = b.autonomy;
  }
  // Уровень допуска вкладки Джарвиса (core/access.ts): приходит только из маршрута /api/leads/jarvis через control.setAccess,
  // у self_config этого поля нет. Чужое значение — отказ, а не молчаливое умолчание.
  if (b.jarvisAccess !== undefined) {
    if (!isAccess(b.jarvisAccess)) throw fail(`Уровень допуска — ${ACCESS_KEYS.join(", ")}`);
    next.jarvisAccess = b.jarvisAccess;
  }
  if (b.autoChainLimit !== undefined) {
    if (!validChainLimit(b.autoChainLimit)) throw fail(`Лимит автоцепочки — целое от 0 до ${AUTO_CHAIN_MAX}`);
    next.autoChainLimit = b.autoChainLimit;
  }
  if (b.limitGuardPct !== undefined) {
    if (!validGuardPct(b.limitGuardPct)) throw fail("Порог лимита от 50 до 100%");
    next.limitGuardPct = Math.round(b.limitGuardPct);
  }
  // Порог своего лимита старшей модели и счётчик консультаций: только панель владельца, у self_config этих полей нет
  // (docs/boundaries/limits.md, workers.md)
  if (b.topGuardPct !== undefined) {
    if (b.topGuardPct !== null && !validGuardPct(b.topGuardPct)) throw fail("Порог лимита старшей модели от 50 до 100% или «как общий»");
    next.topGuardPct = b.topGuardPct === null ? null : Math.round(b.topGuardPct);
  }
  if (b.consultCap !== undefined) {
    if (!validConsults(b.consultCap)) throw fail(`Консультаций старшей модели на запуск — целое от 0 до ${CONSULTS_MAX}`);
    next.consultCap = b.consultCap;
  }
  if (b.engineGuardPct !== undefined) {
    if (!validGuardPct(b.engineGuardPct)) throw fail("Порог лимита другой программы от 50 до 100%");
    next.engineGuardPct = Math.round(b.engineGuardPct);
  }
  // Автопересменка ведущих: только панель владельца, у self_config этого поля нет (docs/boundaries/panel.md)
  if (b.autoHandoff !== undefined) next.autoHandoff = patchAutoHandoff(next.autoHandoff, b.autoHandoff);
  // Пачка отчётов: только панель владельца, у self_config этого поля нет (docs/boundaries/workers.md)
  if (b.reportWaitMin !== undefined) {
    if (!validReportWait(b.reportWaitMin)) throw fail(`Ожидание пачки отчётов — целые минуты от 0 до ${REPORT_WAIT_MAX}`);
    next.reportWaitMin = b.reportWaitMin;
    // ждущие отчёты сверяются с новым сроком сразу: выключил — уходят сейчас
    fx.reportWait = true;
  }
  // Предел шагов исполнителя: только панель владельца, у self_config этого поля нет (docs/boundaries/workers.md).
  // Действует со следующего подъёма процесса: идущий ход доигрывает со своим пределом.
  if (b.workerTurns !== undefined) {
    if (!validWorkerTurns(b.workerTurns)) throw fail(`Предел шагов исполнителя — целое от ${WORKER_TURNS_MIN} до ${WORKER_TURNS_MAX}`);
    next.workerTurns = b.workerTurns;
  }
  // Окно сжатия исполнителя и подсказка у ведущих: только панель владельца, у self_config этих полей нет
  // (docs/boundaries/workers.md). Действуют со следующего подъёма процесса.
  if (b.workerCompactK !== undefined) {
    if (!validWorkerCompact(b.workerCompactK)) throw fail(`Сжатие контекста исполнителя — 0 (не сжимать раньше) или целые тысячи от ${WORKER_COMPACT_MIN} до ${WORKER_COMPACT_MAX}`);
    next.workerCompactK = b.workerCompactK;
  }
  if (b.leadSuggestions !== undefined) {
    if (typeof b.leadSuggestions !== "boolean") throw fail("Подсказка следующей реплики — вкл или выкл");
    next.leadSuggestions = b.leadSuggestions;
  }
  // Уборка и проверка версий — только из панели владельца.
  if (b.autoCleanup !== undefined) {
    if (typeof b.autoCleanup !== "boolean") throw fail("Автоуборка — вкл или выкл");
    next.autoCleanup = b.autoCleanup;
  }
  if (b.updateCheck !== undefined) {
    if (typeof b.updateCheck !== "boolean") throw fail("Проверка обновлений — вкл или выкл");
    next.updateCheck = b.updateCheck;
  }
  // Порог памяти для старта исполнителей: только панель владельца, у self_config этого поля нет (docs/boundaries/workers.md).
  // Ждущие сверяются с новым порогом сразу.
  if (b.memFloorGb !== undefined) {
    if (!validMemFloor(b.memFloorGb)) throw fail(`Порог свободной памяти — 0 (не ждать) или целые ГБ до ${MEM_FLOOR_MAX}`);
    next.memFloorGb = b.memFloorGb;
    fx.memFloor = true;
  }
  // Выключатели «Арсенала»: только панель владельца, у self_config этого поля нет (docs/boundaries/arsenal.md). Идущие
  // процессы дорабатывают с прежним набором, новый — со следующего подъёма процесса.
  if (b.arsenal !== undefined) {
    if (!b.arsenal || typeof b.arsenal !== "object" || Array.isArray(b.arsenal)) throw fail("Выключатели арсенала — объект: skillsOff, mcpOff, mcpAlways");
    for (const key of ["skillsOff", "mcpOff", "mcpAlways"] as const) {
      if (b.arsenal[key] === undefined) continue;
      const list = cleanNames(b.arsenal[key]);
      if (!list) throw fail("Выключатели арсенала — списки имён");
      next.arsenal[key] = list;
    }
    fx.arsenal = true;
  }
  // Папки памяти и проектов: только панель владельца, у self_config этих полей нет (docs/boundaries/folders.md)
  if (b.memoryDir !== undefined || b.projectRoots !== undefined || b.projectDirs !== undefined) {
    Object.assign(next, planFolders(settings, b));
    if (b.projectRoots !== undefined || b.projectDirs !== undefined) fx.folders = true;
  }
  if (b.webDomains !== undefined) {
    // cleanDomains из не-списка сделал бы пустой список: разрешённые сайты владельца стёрлись бы молча
    if (!Array.isArray(b.webDomains)) throw fail("Разрешённые сайты — список");
    next.webDomains = cleanDomains(b.webDomains);
  }
  if (b.browser !== undefined) {
    if (!b.browser || typeof b.browser !== "object" || Array.isArray(b.browser)) throw fail("Настройки браузера — объект: on");
    if (b.browser.on !== undefined && typeof b.browser.on !== "boolean") throw fail("Браузер — вкл или выкл");
    next.browser = { on: b.browser.on ?? settings.browser.on };
    // сервер браузера процесс получает при запуске: живые процессы, которым он положен, поднимутся заново
    if (next.browser.on !== settings.browser.on) fx.browser = true;
  }
  if (b.engines !== undefined) {
    if (!b.engines || typeof b.engines !== "object" || Array.isArray(b.engines)) throw fail("Настройки движков — объект: id → on");
    for (const [id, p] of Object.entries(b.engines)) {
      if (!p || typeof p.on !== "boolean") throw fail("Движок исполнителя — вкл или выкл");
      // Включить можно только движок из списка ядра и только когда его программа готова к запуску
      const problem = engineProblems.get(id);
      if (problem && (p.on || !host.engineList().some((e) => e.id === id))) throw fail(problem);
      // Пишется только отличие от Engine.defaultOn: у Claude Code — «выключен», у остальных — «включён». Старый файл
      // настроек без записи Claude читается как раньше, повторная запись того же ничего не меняет.
      if (p.on === host.engineDefaultOn(id)) delete next.engines[id];
      else next.engines[id] = { on: p.on };
      if (p.on) fx.enginesOn.push(id);
    }
    // Выключенный движок новых процессов не поднимает и на сообщения его запускам ядро отвечает отказом; ход, который
    // уже идёт, доходит до итога. Список моделей у панели меняется сразу, строки лимита выключенного движка уходят.
    fx.engines = true;
  }
  // Уровни моделей и свой порог движка: только панель владельца, у self_config этих полей нет (docs/boundaries/engines.md)
  if (b.engineMinEffort !== undefined) {
    const floors = b.engineMinEffort;
    if (!floors || typeof floors !== "object" || Array.isArray(floors)) throw fail("Укажи программу и наименьший уровень мышления");
    for (const [id, value] of Object.entries(floors)) {
      if (!host.engineList().some(e => e.id === id && e.minEffort)) throw fail("У этой программы нет настройки минимума мышления");
      if (!ordinaryEffort(value)) throw fail("Выбери обычный уровень мышления");
      next.engineMinEffort[id] = value;
    }
  }
  if (b.engineTiers !== undefined) {
    if (!b.engineTiers || typeof b.engineTiers !== "object" || Array.isArray(b.engineTiers)) throw fail("Уровни моделей — объект: id движка → уровень → семья");
    for (const [id, picks] of Object.entries(b.engineTiers)) {
      if (picks === null) {
        if (!host.hasEngine(id)) throw fail(`Неизвестный движок: ${id.slice(0, 40)}`);
        delete next.engineTiers[id];
        continue;
      }
      const problem = host.engineTiersProblem(id, picks);
      if (problem) throw fail(problem);
      next.engineTiers[id] = { ...next.engineTiers[id], ...picks };
    }
  }
  // Роли — после выключателей и уровней программ: годится ли модель роли, судят по тому, что включено этой же правкой.
  // Сами выключатели тоже меняют, на чём идёт роль на «авто», поэтому Джарвис сверяется и с ними
  if (b.mainEngine !== undefined || b.roles !== undefined || b.rolesPreset !== undefined || b.engines !== undefined || b.engineTiers !== undefined || b.engineMinEffort !== undefined) {
    const lead = host.planRoles(settings, next, b);
    if (lead.model) fx.leadModel = true;
    if (lead.effort) fx.leadEffort = true;
  }
  if (b.engineGuards !== undefined) {
    if (!b.engineGuards || typeof b.engineGuards !== "object" || Array.isArray(b.engineGuards)) throw fail("Пороги программ — объект: id движка → порог");
    for (const [id, pct] of Object.entries(b.engineGuards)) {
      if (!host.hasEngine(id)) throw fail(`Неизвестный движок: ${id.slice(0, 40)}`);
      if (pct === null) delete next.engineGuards[id];
      else if (!validGuardPct(pct)) throw fail("Порог лимита программы от 50 до 100%");
      else next.engineGuards[id] = Math.round(pct);
    }
  }
  if (b.consultants !== undefined) {
    if (!b.consultants || typeof b.consultants !== "object" || Array.isArray(b.consultants)) throw fail("Настройки консультантов — объект: id → on, effort, dailyCap, drafts");
    for (const [id, p] of Object.entries(b.consultants)) {
      if (!consultants.has(id)) throw fail(`Неизвестный консультант: ${id.slice(0, 40)}`);
      if (!p || typeof p !== "object" || Array.isArray(p)) throw fail("Настройки консультанта — объект: on, effort, dailyCap, drafts");
      const c: ConsultantPrefs = { ...next.consultants[id] };
      if (p.on !== undefined) {
        if (typeof p.on !== "boolean") throw fail("Консультант — вкл или выкл");
        if (p.on) c.on = true;
        else delete c.on;
      }
      if (p.effort !== undefined) {
        if (typeof p.effort !== "string" || !consultants.hasEffort(id, p.effort)) throw fail("У этого консультанта нет такого уровня мышления");
        c.effort = p.effort;
      }
      if (p.dailyCap !== undefined) {
        if (p.dailyCap === null) delete c.dailyCap;
        else if (!validConsultCap(p.dailyCap)) throw fail(`Потолок вызовов в день — целое от 1 до ${CONSULT_CAP_MAX} или без потолка`);
        else c.dailyCap = p.dailyCap;
      }
      if (p.drafts !== undefined) {
        if (typeof p.drafts !== "boolean") throw fail("Черновики правок — вкл или выкл");
        if (p.drafts && !consultants.canDraft(id)) throw fail("Этот консультант правок не предлагает");
        if (p.drafts) c.drafts = true;
        else delete c.drafts;
      }
      if (Object.keys(c).length) next.consultants[id] = c;
      else delete next.consultants[id];
    }
  }
  return { next, effects: fx };
}
