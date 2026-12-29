// Сравниваем полные каталоги вошедшей программы. Методы протокола проверяем отдельно от моделей.
import path from "node:path";
import { readJson, writeAtomic } from "./files.ts";
import { paths } from "./paths.ts";
import { validEffort } from "./effort.ts";
import { levelMode, levelTitle, priceOf } from "./engines/modes.ts";
import { TIERS, tierRef } from "./engines/tiers.ts";
import type { Engine, Engines } from "./engines/types.ts";
import type { RoleDesk } from "./role-desk.ts";
import type { LeadView } from "./contract.ts";
import { modeWhy } from "./mode-rights.ts";

export interface CapabilityModel {
  id: string;
  title: string;
  levels: string[];
  speeds: string[];
  resolved?: string;
}
export interface Catalog {
  models: CapabilityModel[];
  /** Только для ответа сессии. Семьи уже отобраны движком, уровни общие для сессии. */
  sessionLevels?: string[];
  commands: string[];
  methods: string[];
  methodsMissing?: boolean;
}
/** Дорогую часть (схема Codex, команды Claude) спрашиваем только для ещё не снятой версии. */
export type Capture = (version: unknown, read: () => Catalog | null | Promise<Catalog | null>) => Promise<void>;
interface Snapshot extends Catalog {
  version: string;
  tiers: Record<string, string>;
}
export interface Comparison {
  engine: string;
  title: string;
  from: string;
  to: string;
  at: number;
  ready: string[];
  todo: string[];
  removed: string[];
  paid?: string[];
  warning?: string;
  note?: string;
  protocol?: { added: string[]; removed: string[]; used: string[] };
  fresh: boolean;
}
interface Saved {
  snapshots: Record<string, Snapshot>;
  history: Comparison[];
}
export interface Choice {
  where: string;
  ref: string;
  effort: string;
  now: string | null;
  level: string;
}

/** На момент сравнения. Берём действующий маршрут у ядра, в том числе когда нет замены. */
export function choices(roles: RoleDesk, leads: LeadView[], engines: Engines): Choice[] {
  const out: Choice[] = [];
  const reserves = (where: string, refs: string[]) => refs.forEach((ref, i) =>
    out.push({ where: where + " · резерв " + (i + 1), ref, effort: "", now: engines.resolve(ref), level: "" }));
  for (const { id, title, pick, now } of roles.view()) {
    const ref = pick.model || (id === "consult" ? now?.model : roles.ref(id));
    if (ref) out.push({ where: title, ref, effort: pick.effort, now: now?.model ?? null, level: now?.effort ?? "" });
    reserves(title, pick.fallbacks);
  }
  for (const l of leads) if (!l.senior) {
    const now = l.route.model;
    const available = now && engines.modes(now)?.some(m => m.group === "level" && m.id === l.effort && !modeWhy(m, "lead"));
    out.push({ where: "Помощник «" + l.name + "»", ref: l.model, effort: l.effort, now, level: available ? l.effort : "" });
    reserves(l.name, l.fallbacks);
  }
  return out;
}

const name = (s: unknown): s is string => typeof s === "string" && !!s.trim() && s.length <= 180 && !/[\x00-\x1f]/.test(s);
const names = (v: unknown): v is string[] => Array.isArray(v) && v.every(name);
const distinct = (list: string[]) => new Set(list).size === list.length;
const versionOk = (v: unknown): v is string => typeof v === "string" && /^\d+(?:\.\d+)+(?:[-+][\w.-]+)?$/.test(v);

function complete(s: Snapshot): boolean {
  return !!s && versionOk(s.version) && !!s.tiers && names(Object.values(s.tiers)) && names(s.commands) && names(s.methods)
    && [...s.commands, ...s.methods].every(x => /^[\w./:@-]+$/.test(x))
    && (!s.sessionLevels || (names(s.sessionLevels) && s.sessionLevels.every(validEffort)))
    && Array.isArray(s.models) && !!s.models.length && s.models.every(m => m && name(m.id) && name(m.title)
      && (!m.resolved || name(m.resolved)) && names(m.levels) && m.levels.every(validEffort) && names(m.speeds))
    && distinct(s.models.map(m => m.id));
}

const added = (next: string[], old: string[]) => [...new Set(next)].filter(x => !old.includes(x));

const schemaNote = "Не удалось прочитать внутренние функции Codex. Модели и режимы проверены отдельно.";
function functionsCount(n: number, fresh: boolean): string {
  const last = n % 100 >= 11 && n % 100 <= 14 ? 0 : n % 10;
  if (last === 1) return n + (fresh ? " новая" : "") + " внутренняя функция";
  if (last >= 2 && last <= 4) return n + (fresh ? " новые" : "") + " внутренние функции";
  return n + (fresh ? " новых" : "") + " внутренних функций";
}

function compareMethods(engine: Engine, old: Snapshot, next: Snapshot, result: Comparison) {
  if (next.methodsMissing) {
    result.note = schemaNote + (old.methods.length ? " Сохранён прежний список функций." : "");
    return;
  }
  // Если схема ни разу не пришла, первый удачный список — только основа сравнения.
  if (!old.methods.length) return;
  const gained = added(next.methods, old.methods);
  const lost = added(old.methods, next.methods);
  if (!gained.length && !lost.length) return;
  const used = lost.filter(x => engine.usedMethods?.includes(x));
  result.protocol = { added: gained, removed: lost, used };
  if (used.length) result.warning = "Часть Jarvis может не работать. Codex убрал функции, которые использует Jarvis.";
  if (gained.length) result.todo.push("У Codex " + functionsCount(gained.length, true) + " — проверить, пригодятся ли");
  if (lost.length) result.removed.unshift("Codex · " + functionsCount(lost.length, false));
}

export function compareCapabilities(engine: Engine, old: Snapshot, next: Snapshot, uses: Choice[]): Comparison {
  const result: Comparison = { engine: engine.id, title: engine.title, from: old.version, to: next.version, at: Date.now(), ready: [], todo: [], removed: [], fresh: true };
  const { ready, todo, removed } = result;
  const paid: string[] = [];
  const byId = (s: Snapshot) => new Map(s.models.map(m => [m.id, m]));
  const before = byId(old), after = byId(next);
  const affected = (m: CapabilityModel | null, level?: string) => {
    const places: string[] = [];
    for (const c of uses) {
      const was = old.tiers[c.ref] ?? c.ref;
      if ((m && was !== m.id && was !== m.resolved) || (level && c.effort !== level)) continue;
      const model = c.now && (after.get(c.now)?.title ?? c.now);
      const replacement = !model || (!level && c.now === m?.id) ? "замены нет" : model + " · " + (c.level ? levelTitle(c.level) : "по умолчанию");
      places.push(c.where + " → " + replacement);
    }
    return places.length ? ". " + places.join(". ") : "";
  };
  for (const m of next.models) {
    const prev = before.get(m.id);
    // У сессии ACP собственный список, уже отобранный CATALOG.offered. Кэш каталога может быть вчерашним.
    const session = next.sessionLevels !== undefined;
    const modes = session ? null : engine.modes?.(m.id);
    const visible = session || engine.resolve(m.id) !== null;
    if (engine.paid?.(m.id)) {
      if (!prev || prev.resolved !== m.resolved) paid.push("Модель " + m.title);
      continue;
    }
    if (!prev) (visible ? ready : todo).push("Новая модель " + m.title);
    else if (prev.resolved && m.resolved && prev.resolved !== m.resolved)
      (visible ? ready : todo).push(m.title + " · " + prev.resolved + " → " + m.resolved);
    for (const id of added(m.levels, prev?.levels ?? [])) {
      const mode = modes?.find(x => x.group === "level" && x.id === id);
      const label = mode ?? levelMode(id);
      if (label.money === "yes") {
        paid.push(m.title + " · уровень " + label.title);
        continue;
      }
      const price = priceOf(label);
      const why = mode && modeWhy(mode, "manual");
      if (!prev && label.known && !why && mode) continue;
      (visible && mode && !why ? ready : todo).push(m.title + " · уровень " + label.title + (price ? " · " + price : "") + (why ? " · " + why : ""));
    }
    for (const id of added(m.speeds, prev?.speeds ?? [])) {
      const mode = modes?.find(x => x.group === "speed" && x.id === id);
      const label = mode?.known ? mode.title : id;
      const what = m.title + " · скорость " + label;
      if (mode?.money === "yes") paid.push(what);
      else {
        const price = mode?.known ? priceOf(mode) : "новая, цена неизвестна";
        const why = mode && modeWhy(mode, "manual");
        const line = what + (price ? " · " + price : "");
        if (visible && mode && !why) ready.push(line);
        else todo.push(line + " · " + (why || "проверить подключение"));
      }
    }
  }
  for (const m of old.models) {
    const current = after.get(m.id);
    if (!current) removed.push("Модель " + m.title + affected(m));
    else {
      for (const id of added(m.levels, current.levels)) removed.push(m.title + " · уровень " + levelTitle(id) + affected(m, id));
      for (const id of added(m.speeds, current.speeds)) removed.push(m.title + " · скорость " + (engine.modes?.(m.id)?.find(x => x.group === "speed" && x.id === id)?.title ?? id));
    }
  }
  for (const id of added(next.sessionLevels ?? [], old.sessionLevels ?? [])) {
    const level = levelMode(id);
    const group = level.money === "yes" ? paid : modeWhy(level, "manual") ? todo : ready;
    group.push("Уровень сессии " + level.title + (level.known ? "" : " · новый, цена неизвестна"));
  }
  for (const id of added(old.sessionLevels ?? [], next.sessionLevels ?? []))
    removed.push("Уровень сессии " + levelTitle(id) + affected(null, id));
  const commands = added(next.commands, old.commands);
  if (commands.length) todo.push("Проверить команды " + commands.map(c => "/" + c).join(", "));
  const gone = added(old.commands, next.commands);
  if (gone.length) removed.push("Команды " + gone.map(c => "/" + c).join(", "));
  if (paid.length) result.paid = paid;
  compareMethods(engine, old, next, result);
  return result;
}

interface Deps {
  engines: Engines;
  choices: () => Choice[];
  changed: () => void;
  file?: string;
}
export class Capabilities {
  private readonly file: string;
  private readonly d: Deps;
  private saved: Saved = { snapshots: {}, history: [] };
  private pending = new Map<string, { version: string; done: Promise<void> }>();
  private errors = new Map<string, string>();

  constructor(d: Deps) {
    this.d = d;
    this.file = d.file ?? path.join(paths.data, "capabilities.json");
    try {
      const s = readJson(this.file) as Saved | null;
      if (s && Object.values(s.snapshots).every(complete) && Array.isArray(s.history) && s.history.every(c =>
        c && name(c.engine) && name(c.title) && versionOk(c.from) && versionOk(c.to) && Array.isArray(c.ready) && Array.isArray(c.todo)
        && Array.isArray(c.removed) && [...c.ready, ...c.todo, ...c.removed].every(x => typeof x === "string")
        && (!c.paid || (Array.isArray(c.paid) && c.paid.every(x => typeof x === "string"))) && (!c.warning || name(c.warning)) && (!c.note || name(c.note))
        && (!c.protocol || (names(c.protocol.added) && names(c.protocol.removed) && names(c.protocol.used))))) this.saved = s;
    } catch {
      // Кэш нечитаем — первый полный ответ станет точкой отсчёта.
    }
    for (const { engine } of d.engines.list()) engine.watchCapabilities?.((v, read) => this.capture(engine, v, read));
  }

  view() {
    const on = (id: string) => this.d.engines.on(id);
    return {
      history: this.saved.history.filter(c => on(c.engine)),
      waiting: [...this.pending.keys()].filter(on).map(id => this.d.engines.get(id)!.title),
      errors: [...this.errors].filter(([id]) => on(id)).map(([, text]) => text),
    };
  }

  /** Обычное обновление каталога в реестре. Экземпляр сервера и одновременные запросы ведёт сам движок. */
  async refresh(id: string, version: string) {
    if (!this.d.engines.on(id) || this.saved.snapshots[id]?.version === version) return;
    if (this.pending.get(id)?.version !== version) await this.d.engines.models(true, new Set([id]));
    await this.pending.get(id)?.done;
  }

  private async capture(engine: Engine, version: unknown, read: Parameters<Capture>[1]) {
    const id = engine.id;
    const old = this.saved.snapshots[id];
    if (!this.d.engines.on(id) || !versionOk(version) || old?.version === version || this.pending.get(id)?.version === version) return;
    const { promise: done, resolve } = Promise.withResolvers<void>();
    this.pending.set(id, { version, done });
    this.errors.delete(id);
    try {
      if (old) this.d.changed();
      const data = await read();
      if (this.pending.get(id)?.done !== done || !this.d.engines.on(id)) return;
      const tiers = Object.fromEntries(TIERS.flatMap(t => {
        const m = engine.tierModel?.(t);
        return m ? [[tierRef(t), m]] : [];
      }));
      const snapshot = data && { ...data, version, tiers, methods: data.methodsMissing ? old?.methods ?? [] : data.methods };
      if (!snapshot || !complete(snapshot) || (old?.commands.length && !snapshot.commands.length)
        || (old?.methods.length && !snapshot.methods.length) || (old?.sessionLevels?.length && !snapshot.sessionLevels?.length))
        throw Error("неполный ответ");
      let history = this.saved.history;
      if (old) {
        const local = (ref: string) => ref.startsWith(id + "/") ? ref.slice(id.length + 1) : ref;
        const uses = this.d.choices().filter(c => this.d.engines.idOf(c.ref) === id).map(c => ({ ...c, ref: local(c.ref), now: c.now && local(c.now) }));
        const diff = compareCapabilities(engine, old, snapshot, uses);
        history = [diff, ...history.map(c => c.engine === id ? { ...c, fresh: false } : c)].slice(0, 5);
      }
      this.save({ snapshots: { ...this.saved.snapshots, [id]: snapshot }, history });
    } catch {
      if (this.pending.get(id)?.done === done) this.errors.set(id, engine.title + " · не удалось сохранить полный список. Повторю при следующем ответе программы.");
    } finally {
      resolve();
      if (this.pending.get(id)?.done === done) {
        this.pending.delete(id);
        this.d.changed();
      }
    }
  }

  dismiss(id: string, version: string) {
    if (this.saved.history.some(c => c.engine === id && c.to === version && c.fresh))
      this.save({ ...this.saved, history: this.saved.history.map(c => c.engine === id && c.to === version ? { ...c, fresh: false } : c) });
  }

  private save(s: Saved) {
    writeAtomic(this.file, JSON.stringify(s));
    this.saved = s;
  }
}
