// Реестр ведущих: Джарвис (старший, всегда есть) и помощники владельца. Знает профили, файл leads.json, кто чей запуск,
// создание и закрытие. Потолка числа помощников нет (решение владельца 11.12: по помощнику на проект). Как доставляются
// отчёты и что внутри разговора — дело самого ведущего (core/lead.ts).
import path from "node:path";
import { randomUUID } from "node:crypto";
import { fail } from "./errors.ts";
import { readJson, writeAtomic } from "./files.ts";
import type { Run } from "./runner.ts";
import { Lead, REPORT_GAP, SENIOR, type LeadHost, type LeadProfile } from "./lead.ts";
import { TIERS_REV, backupBeforeTiers, backupOnce } from "./schedule.ts";
import { cleanAccess } from "./access.ts";
import { cleanFallbacks } from "./roles.ts";

/** Суффикс копии leads.json перед переездом профилей с одного проекта (projectId) на список (projectIds). */
export const BEFORE_PROJECTS = "before-projects";
export const NAME_MIN = 2;
export const NAME_MAX = 24;
export const ABOUT_MAX = 600;
/** Предел письма между ведущими: письмо — записка по делу, а не отчёт; длинное — файлом в agent/. */
export const LETTER_MAX = 4000;
/** Сколько непрочитанных писем от одного отправителя может лежать у получателя: круг без владельца упирается сюда. */
export const LETTERS_UNREAD_MAX = 3;

/** Список проектов без мусора и повторов, в прежнем порядке. */
export const projectList = (raw: unknown[]): string[] => [...new Set(raw.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()))];

/**
 * Проекты профиля из файла. Прежний формат — одно поле projectId (строка или null) — переводится при чтении: строка →
 * [id], null → []. В файл пишется только projectIds.
 */
function projectsOf(p: Record<string, unknown>): string[] {
  if (Array.isArray(p.projectIds)) return projectList(p.projectIds);
  return typeof p.projectId === "string" ? projectList([p.projectId]) : [];
}

/** Профиль из файла: чужое и битое пропускается, а не роняет ядро. */
function profileOf(x: unknown): LeadProfile | null {
  const p = x as Record<string, unknown> | null;
  if (!p || typeof p.id !== "string" || !/^[a-z0-9]{8}$/.test(p.id) || typeof p.name !== "string" || typeof p.model !== "string") return null;
  return {
    id: p.id,
    name: p.name.slice(0, NAME_MAX),
    model: p.model,
    effort: typeof p.effort === "string" ? p.effort : "",
    projectIds: projectsOf(p),
    about: typeof p.about === "string" ? p.about.slice(0, ABOUT_MAX) : "",
    ...(p.access !== undefined ? { access: cleanAccess(p.access) } : {}),
    ...(Array.isArray(p.fallbacks) ? { fallbacks: cleanFallbacks(p.fallbacks) } : {}),
    createdAt: typeof p.createdAt === "number" ? p.createdAt : 0,
    closedAt: typeof p.closedAt === "number" ? p.closedAt : null,
  };
}

export class Leads {
  readonly senior: Lead;
  private readonly map = new Map<string, Lead>();
  private readonly host: LeadHost;
  /** Файл профилей помощников. null — только в памяти (проверки): тогда после перезапуска есть один Джарвис. */
  private readonly file: string | null;
  /** Окно склейки отчётов у каждого ведущего, мс (core/lead.ts, REPORT_GAP). */
  private readonly gapMs: number;
  /**
   * Файл профилей есть, но не читается или повреждён — словами для владельца; null — порядок. Пока он не исправлен,
   * профили не пишутся (save отказывает): иначе пустое состояние затёрло бы файл с помощниками.
   */
  problem: string | null = null;

  /**
   * tierRef — разовый переезд профилей на уровни моделей (решение владельца 06.12): имя модели → ссылка на её уровень
   * («opus» → «tier:mid»), имя без объявленного уровня остаётся. Идёт один раз: после него в файле отметка TIERS_REV,
   * и модель, которую владелец потом выберет помощнику сам, переезд больше не трогает.
   */
  constructor(host: LeadHost, file: string | null, gapMs = REPORT_GAP, tierRef?: (model: string) => string) {
    this.host = host;
    this.file = file;
    this.gapMs = gapMs;
    this.senior = new Lead({ id: SENIOR, name: "Джарвис", model: "", effort: "", projectIds: [], about: "", createdAt: 0, closedAt: null }, host, gapMs);
    this.map.set(SENIOR, this.senior);
    if (!file) return;
    let raw: { leads?: unknown[]; tiersRev?: unknown };
    try {
      const got = readJson(file);
      // файла ещё нет: есть один Джарвис
      if (got === null) return;
      if (!got || typeof got !== "object" || Array.isArray(got) || ("leads" in got && !Array.isArray(got.leads))) throw new Error(`${path.basename(file)} повреждён: нет списка профилей`);
      raw = got;
    } catch (e) {
      // Повреждённый файл — не «нет файла»: пустое состояние затёрло бы профили следующей записью. Файл не трогаем,
      // помощников не поднимаем, запись профилей отказывает со словами (save), владелец видит строку в разговоре Джарвиса
      this.problem = `Файл помощников не прочитан: ${(e as Error).message} (${file}). Помощники не загружены, файл не тронут, новые не заводятся. Исправь файл или убери его и перезапусти ядро.`;
      console.error(`[leads] ${this.problem}`);
      return;
    }
    const move = raw.tiersRev !== TIERS_REV && tierRef ? tierRef : null;
    // Профиль прежнего формата (projectId без projectIds): прежний код читает только его, а запись его уберёт
    const oldProjects = (raw.leads ?? []).some((x) => !!x && typeof x === "object" && "projectId" in x && !("projectIds" in x));
    for (const x of raw.leads ?? []) {
      const p = profileOf(x);
      if (p && move) p.model = move(p.model);
      if (p && !this.map.has(p.id)) this.map.set(p.id, new Lead(p, host, gapMs));
    }
    // Перед перезаписью — копия рядом: откат на прежний код не стоит владельцу профилей (без неё откат на код до
    // списка проектов молча сделал бы всех помощников свободными). Сам перенос проектов — при чтении (profileOf),
    // файл перепишет первая же запись; копию надо снять до неё.
    try {
      if (oldProjects) backupOnce(file, BEFORE_PROJECTS);
      if (move) {
        backupBeforeTiers(file);
        this.save();
      }
    } catch (e) {
      // переезд живёт в памяти и повторится при следующем старте: файл владельца прежний
      console.error("[leads] переезд профилей не записан:", (e as Error).message);
    }
  }

  /** Ведущий по id, включая закрытых: их запуски остаются в истории. */
  byId(id: string): Lead | undefined {
    return this.map.get(id);
  }

  /** Открытый ведущий по id или отказ 404 — тот, что видит панель. */
  open(id: string): Lead {
    const l = this.map.get(id);
    if (!l || l.closed) throw fail("Помощник не найден или закрыт", 404);
    return l;
  }

  /**
   * Чей запуск. Журнал без поля lead — Джарвиса (у Run оно тогда уже "jarvis"). Неизвестный id к Джарвису не сводится:
   * поздний отчёт закрытого или чужого помощника потратил бы ход Джарвиса.
   */
  of(run: Run): Lead | undefined {
    return this.map.get(run.lead);
  }

  /** Все известные ведущие, включая закрытых (их отчёты отбрасываются). */
  all(): Lead[] {
    return [...this.map.values()];
  }

  /** Открытые: первым Джарвис, дальше по времени создания. */
  list(): Lead[] {
    return [this.senior, ...this.helpers()];
  }

  helpers(): Lead[] {
    return [...this.map.values()].filter((l) => !l.senior && !l.closed).sort((a, b) => a.profile.createdAt - b.profile.createdAt);
  }

  /** Имя помощника: 2–24 знака, не повторяется среди открытых (без учёта регистра) и не «Джарвис». */
  checkName(raw: unknown, self?: string): string {
    const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
    if (name.length < NAME_MIN || name.length > NAME_MAX) throw fail(`Имя помощника — от ${NAME_MIN} до ${NAME_MAX} знаков`);
    // имя стоит в TASKS.md внутри ёлочек («от «Пятница»»): с ёлочками внутри подпись не прочиталась бы
    if (/[«»]/.test(name)) throw fail("Имя помощника — без кавычек-ёлочек « »: ими подписаны его пункты в задачах");
    const low = name.toLowerCase();
    const taken = low === "джарвис" || low === "jarvis" || this.helpers().some((l) => l.id !== self && l.name.toLowerCase() === low);
    if (taken) throw fail(`Помощник с именем «${name}» уже есть`);
    return name;
  }

  /**
   * Завести помощника. Модель, уровень и проекты уже проверило ядро: оно знает движки и проекты. Потолка числа нет:
   * каждый помощник — процесс Claude Code на машине владельца, меру держит он сам.
   */
  create(p: { name: string; model: string; effort: string; fallbacks: string[]; projectIds: string[]; about: string }): Lead {
    if (this.problem) throw fail(this.problem, 409);
    const name = this.checkName(p.name);
    let id = "";
    do id = randomUUID().replace(/-/g, "").slice(0, 8);
    while (this.map.has(id));
    const lead = new Lead({ id, name, model: p.model, effort: p.effort, ...(p.fallbacks.length ? { fallbacks: [...p.fallbacks] } : {}), projectIds: [...p.projectIds], about: p.about, createdAt: Date.now(), closedAt: null }, this.host, this.gapMs);
    this.map.set(id, lead);
    try {
      this.save();
    } catch (e) {
      // помощник без записи на диске исчез бы с перезапуском: отказ целиком
      this.map.delete(id);
      throw e;
    }
    return lead;
  }

  /**
   * Письмо от одного ведущего другому. Хода получателя не начинает: письмо ложится в оба разговора, у получателя —
   * непрочитанным, и уходит его модели с его следующим ходом (Lead.readLetters). Адресат — имя или id: сначала среди
   * открытых (имя у закрытого может совпасть с открытым), «закрыт» — только если открытого с таким именем нет.
   * text уже очищен от значений хранилища (maskVault — у ядра). Отказ — исключением со словами для отправителя.
   */
  tell(from: Lead, to: string, text: string): Lead {
    if (from.closed) throw fail("Ты закрыт владельцем: письма от тебя больше не отправляются.", 409);
    const ref = to.trim().replace(/^«|»$/g, "").toLowerCase();
    const body = text.trim();
    if (!body) throw fail("Пустое письмо: напиши, что нужно адресату.");
    if (body.length > LETTER_MAX) throw fail(`Письмо длиннее ${LETTER_MAX} знаков (${body.length}): сократи до сути, подробности — файлом в agent/ со ссылкой в письме.`);
    const named = (l: Lead) => l.id === ref || l.name.toLowerCase() === ref || (l.senior && ref === "jarvis");
    const target = this.list().find(named);
    if (!target) {
      const gone = this.all().find((l) => l.closed && named(l));
      const open = this.list().filter((l) => l.id !== from.id).map((l) => l.name);
      const who = open.length ? `Писать можно: ${open.join(", ")}.` : "Других ведущих сейчас нет.";
      throw fail(gone ? `Помощник «${gone.name}» закрыт: письмо не доставлено. ${who}` : `Ведущего «${to.trim()}» нет. ${who}`, 404);
    }
    if (target.id === from.id) throw fail("Письмо самому себе не отправляю: запиши это в заметки или в «Жду».");
    const waiting = target.unread().filter((l) => l.from === from.id).length;
    if (waiting >= LETTERS_UNREAD_MAX)
      throw fail(`У «${target.name}» уже ${waiting} непрочитанных письма от тебя: новое не отправлю, пока он их не прочтёт. Срочное для владельца клади в «Жду».`, 409);
    const letter = { k: "letter" as const, id: randomUUID(), t: Date.now(), from: from.id, fromName: from.name, to: target.id, toName: target.name, text: body };
    target.receive(letter);
    from.current()?.addItem({ ...letter, dir: "out" });
    return target;
  }

  /**
   * Записать профили помощников атомарно (core/files.ts). Старшего в файле нет: его модель и уровень — в настройках.
   * Повреждённый файл не перезаписывается (problem) — 409 словами; сбой записи — 500: вызывающий действует от владельца,
   * и тот видит, что правка профиля на диск не легла.
   */
  save() {
    if (!this.file) return;
    if (this.problem) throw fail(this.problem, 409);
    const leads = [...this.map.values()].filter((l) => !l.senior).map((l) => l.profile);
    try {
      writeAtomic(this.file, JSON.stringify({ tiersRev: TIERS_REV, leads }, null, 1));
    } catch (e) {
      console.error("[leads] профили не записаны:", (e as Error).message);
      throw fail(`Профили помощников не записаны на диск (${(e as NodeJS.ErrnoException).code ?? (e as Error).name}): правка действует до перезапуска ядра`, 500);
    }
  }
}
