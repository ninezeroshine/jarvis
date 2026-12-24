// «Коротко» от Джарвиса для проектов, где агент проекта ещё не завёл блок в PROJECT.md.
// Модель зовётся только при изменении проекта (отпечаток из уже собранных времён), по одному,
// не больше BRIEFS_PER_HOUR в час. Не изменилось — ноль токенов. Хранится в %LOCALAPPDATA%\Jarvis.
// Какая программа и модель пишет, решает роль «Сводки» (RoleDesk.ask): здесь только данные, просьба и сверка ответа.
import fs from "node:fs";
import path from "node:path";
import type { EngineAsk } from "./engines/types.ts";
import { paths } from "./paths.ts";
import { writeAtomic } from "./files.ts";
import { redact } from "./redact.ts";
import { briefFingerprint, readCommits, type Project, type StoredBrief } from "./projects.ts";
import type { SessionRecord } from "./history.ts";

const FILE = path.join(paths.data, "briefs.json");
export const BRIEFS_PER_HOUR = 10;
const ACTIVE_DAYS = 30;
/** Пока в проекте идёт работа, «коротко» не пишем: каждая строка живой сессии сдвигает отпечаток. */
export const QUIET_MS = 25 * 60e3;
/** Не чаще раза в несколько часов на проект — кроме кнопки «Обновить». */
export const MIN_GAP_MS = 4 * 3600e3;
/** Сколько ждать ответа программы: дольше — вызов снимается, и следующая попытка идёт после паузы. */
const ASK_MS = 90e3;

const SYSTEM = `Ты пишешь владельцу проекта короткую карточку состояния, по-русски, простыми словами.
Три поля:
- now — что сейчас происходит в проекте (до 15 слов);
- next — ближайший следующий шаг (до 15 слов);
- you — что нужно от владельца: решение, проверка, ответ (до 15 слов), или «ничего».
Без жаргона, путей к файлам и названий веток, если без них понятно. Опирайся только на данные ниже.
Если данных мало, скажи об этом коротко в now.`;

/** Строгая: у Codex каждое поле схемы обязательно, а лишние запрещены. */
const SCHEMA = {
  type: "object",
  properties: { now: { type: "string" }, next: { type: "string" }, you: { type: "string" } },
  required: ["now", "next", "you"],
  additionalProperties: false,
};

export interface BriefsDeps {
  projects: () => Project[];
  sessionsOf: (p: Project) => SessionRecord[];
  titleOf: (r: SessionRecord) => string;
  /** Решения владельца: открытые задачи проекта и «Заметки Джарвиса» — без них подсказка противоречит решённому. */
  decisionsOf?: (p: Project) => string;
  /** Предохранитель квоты: если false (лимит исчерпан или выше порога), фоновые подсказки ждут. */
  canSpend?: () => boolean;
  /**
   * Почему подсказки ждут (программа роли выключена, её лимит исчерпан, первый запуск не пройден) или null. В отличие от
   * canSpend держит и кнопку «Обновить»: программа не вызывается вовсе. Очередь при этом сохраняется.
   */
  waits?: () => string | null;
  onChange: () => void;
  /** Служебный вызов программы роли «Сводки» (RoleDesk.ask). */
  ask: (o: Pick<EngineAsk, "system" | "prompt" | "schema" | "signal">) => Promise<unknown>;
  /** Проверки выключают запись в %LOCALAPPDATA%\Jarvis\briefs.json. */
  persist?: boolean;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s);

/** Без PROJECT.md сессий берётся больше: все за эти дни (не больше BARE_MAX), а не четыре последних. */
const BARE_DAYS = 14;
const BARE_MAX = 10;

/**
 * Что видит модель: выдержка из PROJECT.md, последние сессии с итогами, последние коммиты. Без PROJECT.md — начало
 * README.md и сессии за BARE_DAYS дней: по четырём сессиям карточка выходила «данных мало» (аудит 12.12).
 */
export function briefInput(p: Project, sessions: SessionRecord[], titleOf: (r: SessionRecord) => string, decisions = ""): string {
  let md = "";
  if (p.path && p.hasProjectMd) {
    try {
      md = fs.readFileSync(path.join(p.path, "PROJECT.md"), "utf8");
    } catch {
      // нет доступа — опираемся на сессии
    }
  }
  let readme = "";
  if (!md && p.path) {
    try {
      readme = fs.readFileSync(path.join(p.path, "README.md"), "utf8");
    } catch {
      // README нет — только сессии и коммиты
    }
  }
  const sorted = [...sessions].sort((a, b) => (b.lastAt ?? 0) - (a.lastAt ?? 0));
  const edge = Date.now() - BARE_DAYS * 86400e3;
  const ss = md ? sorted.slice(0, 4) : sorted.filter((r, i) => i < 4 || (r.lastAt ?? 0) > edge).slice(0, BARE_MAX);
  const commits = p.path ? readCommits(p.path, 5) : [];
  const parts = [
    `Проект: ${p.name}`,
    md ? `PROJECT.md (начало):\n${clip(md, 3500)}` : readme ? `PROJECT.md нет. README.md (начало):\n${clip(readme, 2500)}` : "PROJECT.md и README.md нет.",
    ss.length
      ? `Последние сессии:\n${ss.map((r) => `- ${r.lastAt ? new Date(r.lastAt).toISOString().slice(0, 10) : "?"} «${titleOf(r)}»; последний промпт: ${clip(r.lastPrompt ?? "—", 200)}; итог: ${clip(r.lastReply ?? "—", 400)}`).join("\n")}`
      : "Сессий не было.",
    commits.length ? `Последние коммиты:\n${commits.map((c) => `- ${new Date(c.t).toISOString().slice(0, 10)} ${clip(c.message, 120)}`).join("\n")}` : "",
    decisions ? `Решения и задачи владельца (главнее всего остального, не противоречь им):\n${clip(decisions, 2500)}` : "",
  ];
  return redact(parts.filter(Boolean).join("\n\n"));
}

export class Briefs {
  store: Record<string, StoredBrief> = {};
  private queue: string[] = [];
  private running = false;
  private stamps: number[] = [];
  /** Когда подсказка проекта не удалась: до MIN_GAP_MS сам проект в очередь не встаёт. */
  private failedAt = new Map<string, number>();
  private readonly d: BriefsDeps;
  lastError: string | null = null;

  constructor(deps: BriefsDeps) {
    this.d = deps;
  }

  load() {
    try {
      this.store = JSON.parse(fs.readFileSync(FILE, "utf8")) as Record<string, StoredBrief>;
    } catch {
      this.store = {};
    }
  }

  private save() {
    if (this.d.persist === false) return;
    writeAtomic(FILE, JSON.stringify(this.store));
  }

  private fp(p: Project): string {
    return briefFingerprint(p, p.path ? (readCommits(p.path, 1)[0]?.t ?? null) : null);
  }

  /**
   * Поставить в очередь проекты без своего блока, активные за месяц, у которых изменился отпечаток —
   * но только затихшие (QUIET_MS) и не чаще MIN_GAP_MS с прошлой подсказки или неудачи: каждая попытка — вызов модели.
   * Проект без папки (удалён, осталась история) не нужен никому, и модель на него не тратится.
   */
  plan(now = Date.now()) {
    const horizon = now - ACTIVE_DAYS * 86400e3;
    for (const p of this.d.projects()) {
      if (p.kind !== "documents" || !p.path || p.status === "archived" || (p.brief && p.brief.source === "project")) continue;
      if (!p.lastAt || p.lastAt < horizon || now - p.lastAt < QUIET_MS) continue;
      const stored = this.store[p.id];
      if (stored && (stored.fp === this.fp(p) || now - stored.at < MIN_GAP_MS)) continue;
      if (this.queue.includes(p.id) || now - (this.failedAt.get(p.id) ?? -Infinity) < MIN_GAP_MS || !fs.existsSync(p.path)) continue;
      this.queue.push(p.id);
    }
  }

  /** Обновить по просьбе владельца — вне очереди, но в пределах часового потолка. */
  force(id: string) {
    this.queue = [id, ...this.queue.filter((x) => x !== id)];
    this.failedAt.delete(id);
    if (this.store[id]) this.store[id] = { ...this.store[id]!, fp: "" };
  }

  get pending() {
    return this.queue.length;
  }

  async tick(bypassGuard = false): Promise<void> {
    if (this.running || !this.queue.length || this.d.waits?.()) return;
    if (!bypassGuard && this.d.canSpend && !this.d.canSpend()) return;
    const hour = Date.now() - 3600e3;
    this.stamps = this.stamps.filter((t) => t > hour);
    if (this.stamps.length >= BRIEFS_PER_HOUR) return;
    const id = this.queue.shift()!;
    const p = this.d.projects().find((x) => x.id === id);
    if (!p) return;
    this.running = true;
    this.stamps.push(Date.now());
    try {
      const b = await this.generate(p);
      this.store[id] = { fp: this.fp(p), now: b.now, next: b.next, you: b.you, at: Date.now() };
      this.save();
      this.lastError = null;
      this.failedAt.delete(id);
      this.d.onChange();
    } catch (e) {
      this.lastError = `${p.name}: ${(e as Error).message}`;
      // Программа не вошла в подписку: модель не звалась, проект не виноват — ждёт входа первым в очереди, а не паузы
      if ((e as { kind?: unknown }).kind === "auth") this.queue.unshift(id);
      else this.failedAt.set(id, Date.now());
    } finally {
      this.running = false;
    }
  }

  private async generate(p: Project): Promise<{ now: string; next: string; you: string }> {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error(`нет ответа за ${ASK_MS / 1000} секунд`)), ASK_MS);
    try {
      const out = (await this.d.ask({
        system: SYSTEM, prompt: briefInput(p, this.d.sessionsOf(p), this.d.titleOf, this.d.decisionsOf?.(p) ?? ""), schema: SCHEMA, signal: abort.signal,
      })) as Record<string, unknown> | null;
      // Схему держит программа, а не ядро: пустая или чужая карточка на диск не пишется
      const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
      const now = text(out?.now);
      if (!now) throw new Error("модель не вернула карточку");
      return { now, next: text(out?.next), you: text(out?.you) || "ничего" };
    } finally {
      clearTimeout(timer);
    }
  }
}
