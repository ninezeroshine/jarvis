// Захват папки проекта: единственный вход в право записи для исполнителей ведущих (docs/boundaries/workers.md,
// «Два ведущих в одном проекте»). Здесь только решение «кто держит папку»; слова для ленты, очередь и кнопку
// «Запустить всё равно» ведёт Control (core/control.ts).
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { Mode } from "./run-types.ts";
import type { Run } from "./runner.ts";

import { readTargetsOf } from "./commands.ts";
import { insideDir, placeKey } from "./paths.ts";
import { rightsOf } from "./roles.ts";

const intersects = (a: string, b: string) => insideDir(a, b) || insideDir(b, a);

const fileKey = (r: Run, f: string) => placeKey(path.resolve(r.cwd, f));
const keys = (r: Run) => (r.writeFiles ?? []).map(f => fileKey(r, f));

/** Ключ папки запуска: папка у запуска одна на всю жизнь, а спрашивают её на каждой сборке списка запусков. */
const places = new WeakMap<Run, string>();
function runPlace(r: Run): string {
  const known = places.get(r);
  if (known !== undefined) return known;
  const key = placeKey(r.cwd);
  places.set(r, key);
  return key;
}

/** Объявленные файлы запуска a, которые объявил и b, — как их назвал a. */
export function sharedFiles(a: Run, b: Run): string[] {
  if (!a.writeFiles?.length || !b.writeFiles?.length) return [];
  const right = keys(b);
  return a.writeFiles.filter(f => {
    const key = fileKey(a, f);
    return right.some(y => intersects(key, y));
  });
}

function conflict(a: Run, b: Run) {
  if (a.lead !== b.lead && intersects(runPlace(a), runPlace(b))) return true;
  return sharedFiles(a, b).length > 0;
}

/**
 * Подпись состояния для сравнения перед записью. Данные и пути остаются в памяти. known — прежняя подпись для показа:
 * номер файла, размер и метки времени те же — содержимое заново не читается. Решения (запись, итог, приёмка) её не
 * передают: у быстрых записей одинакового размера на Windows могут совпасть даже обе метки времени.
 */
export function versionOf(key: string, known?: string) {
  try {
    const st = fs.statSync(key, { bigint: true });
    const stat = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, ""].join("-");
    if (known?.startsWith(stat)) return known;
    return stat + (st.isFile() && st.size <= 524288n ? createHash("sha256").update(fs.readFileSync(key)).digest("hex") : "");
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ENOENT" ? "missing" : "unknown";
  }
}

const mutations = new Set(["Write", "Edit", "MultiEdit", "NotebookEdit", "CodexDeleteFile"]);
type Claim = { key: string; version: string; write: boolean; partial?: boolean };

/**
 * Сверка обращений к файлам у исполнителей, которые работают рядом (docs/boundaries/workers.md, «Согласование записей»).
 * Запись держит свой файл, пока вызов идёт (в том числе пока ждёт карточки владельца), и сверяет его версию с основанием
 * запуска: чтением через Read, явным чтением оболочкой или своей прошлой записью. Путь берётся как есть: файл
 * проекта, рабочей копии рядом или временной папки.
 *
 * Команда оболочки папку не держит и соседей не ждёт. Какие файлы она тронет, ядро не знает, а отказ ей ничего не
 * сверяет: 18.12 десять исполнителей одного ведущего получали его на ls, сборку и правки своих файлов, пока у соседа шла
 * любая команда, не признанная чтением. Что команда соседа изменила, ловит сверка версии при следующей записи файла.
 */
export class WriteGuard {
  private readonly holds = new Map<Run, Map<string, Claim>>();
  private readonly pending = new WeakMap<Run, Map<string, Claim[]>>();

  begin(r: Run) {
    if (r.role !== "work" || !r.writeFiles.length) return;
    const records = new Map<string, Claim>();
    for (const key of keys(r)) if (insideDir(key, placeKey(r.cwd)))
      records.set(key, { key, version: versionOf(key), write: false });
    this.holds.set(r, records);
  }

  release(r: Run) {
    this.holds.delete(r);
    this.pending.delete(r);
  }

  // Предварительные наборы нужны планировщику. Перед реальным вызовом проверяем фактический путь заново.
  check(r: Run, id: string, name: string, input: Record<string, unknown>, policyOnly = false): string | null {
    if (r.kind !== "worker" || !r.role || rightsOf(r.role) === "inspect") return null;
    id = id.replace(/#\d+$/, "");
    const raw = input.file_path ?? input.notebook_path ?? input.path;
    const shell = name === "Bash" || name === "PowerShell";
    if (shell || name === "Read") {
      // Первый перехват снимает версию. Решение карточки и сам вызов не должны её освежать.
      if (policyOnly || !id || this.pending.get(r)?.has(id)) return null;
      const partial = new Set<string>();
      const files = shell
        ? readTargetsOf(typeof input.command === "string" ? input.command : "", name === "Bash" ? "bash" : "powershell", r.cwd, partial)
        : typeof raw === "string" && raw ? [raw] : [];
      if (!files.length) return null;
      const byId = this.pending.get(r) ?? new Map<string, Claim[]>();
      byId.set(id, files.map(file => {
        const key = fileKey(r, file);
        const part = shell ? partial.has(file) : input.limit != null || input.offset != null || input.pages != null;
        const version = versionOf(key);
        // Файла нет — непрочитанной части тоже нет: Write его создаёт. Успел появиться — отказ даст сверка версии
        return { key, version, write: false, partial: part && version !== "missing" };
      }));
      this.pending.set(r, byId);
      return null;
    }
    if (!mutations.has(name) || !writes(r)) return null;
    if (typeof raw !== "string" || !raw) return null; // пути нет — сверять нечего
    const key = fileKey(r, raw);
    const own = this.holds.get(r) ?? new Map<string, Claim>();
    const before = own.get(key);
    for (const [other, claims] of this.holds) {
      if (other === r || !inPlace(other)) continue;
      if ([...claims.values()].some(x => x.write && intersects(x.key, key)))
        return `Пересечение правок: ${path.basename(raw)} сейчас правит другой исполнитель. Займись остальным и вернись к файлу позже: перечитай его и объедини изменения. Файл так и занят — назови его в отчёте.`;
    }
    if (before && (before.version === "unknown" || before.version !== versionOf(key)))
      return "Файл изменился после чтения. Сохрани предложенную правку, перечитай актуальный файл (например, Get-Content -Encoding UTF8 -LiteralPath 'путь к файлу') и объедини версии без перезаписи.";
    if (before?.partial && (name === "Write" || name === "CodexDeleteFile" || (name === "Edit" && input.old_string === "" && input.new_string === "")))
      return "Файл прочитан частично. Для полной перезаписи перечитай его целиком (Get-Content -Raw -LiteralPath 'путь к файлу') или внеси точечную правку.";
    if (policyOnly) return null;
    const entry: Claim = { key, version: before?.version ?? versionOf(key), write: true, partial: !!before?.partial };
    own.set(key, entry);
    this.holds.set(r, own);
    if (id) {
      const byId = this.pending.get(r) ?? new Map<string, Claim[]>();
      byId.set(id, [...(byId.get(id) ?? []).filter(x => x.key !== key), entry]);
      this.pending.set(r, byId);
    }
    return null;
  }

  finished(r: Run, id: string, success: boolean) {
    id = id.replace(/#\d+$/, "");
    const calls = this.pending.get(r);
    for (const c of calls?.get(id) ?? []) {
      if (!c.write) {
        if (!success) continue;
        const own = this.holds.get(r) ?? new Map<string, Claim>();
        const before = own.get(c.key);
        // У объявленного пути partial ещё не задан. Только полное чтение или своя запись дают false.
        if (before?.write || (c.partial && before?.partial === false && before.version === c.version)) continue;
        own.set(c.key, c);
        this.holds.set(r, own);
        continue;
      }
      if (this.holds.get(r)?.get(c.key) !== c) continue;
      if (success) c.version = versionOf(c.key);
      c.write = false;
    }
    calls?.delete(id);
  }
}

/**
 * Запуск в режиме mode пишет в папку проекта: исполнитель ведущего с ролью, кроме разведки и приёмки, не в режиме plan. Ручная
 * сессия владельца (роли нет) не ждёт и не держит; план до утверждения только читает.
 */
export const writes = (r: Run, mode: Mode = r.mode) => r.kind === "worker" && r.role !== null && rightsOf(r.role) !== "inspect" && mode !== "plan";

/** Писатель на месте: работает, ждёт клика владельца или ждёт ответов на свой лист опроса — его правки на середине. */
const inPlace = (o: Run) => o.isActive || (o.status === "idle" && !!o.openSurvey());

export class Claims {
  /** Ждущий → писатель, который его держит, о чём заметка уже положена (Control.noteHolds). */
  readonly noted = new Map<string, string>();
  /** Исключение действует до старта и только на показанную владельцу причину. */
  readonly forced = new Map<string, Set<string>>();

  permit(run: string, reason: string) {
    const permit = this.forced.get(run) ?? new Set<string>();
    permit.add(reason);
    this.forced.set(run, permit);
  }

  permitted(run: string, reason: string) { return !!this.forced.get(run)?.has(reason); }
  /** Все запуски ядра по id (Control.runs). */
  private readonly runs: ReadonlyMap<string, Run>;

  constructor(runs: ReadonlyMap<string, Run>) {
    this.runs = runs;
  }

  /**
   * Кто держит папку запуска r. Без mode — для того, кто уже просит запись: ждёт старта или продолжения в очереди
   * (queued) или держит утверждённый план до свободной папки (planHeld). С mode — проверка перехода живого запуска в
   * этот режим: утверждение плана, ручная смена режима. null — писать можно.
   *
   * Держит писатель другого ведущего на месте (inPlace) в той же папке (placeKey). Ждущий старта и план, который ждёт
   * папку, не держат никого. У одного ведущего учитываем пересечение объявленных файлов.
   */
  holder(r: Run, mode?: Mode): Run | null {
    if (mode === undefined && r.status !== "queued" && !r.planHeld) return null;
    if (!writes(r, mode ?? r.planHeld?.mode ?? r.mode)) return null;
    for (const o of this.runs.values()) {
      if (o === r || !writes(o) || !inPlace(o)) continue;
      if (!this.permitted(r.id, "writer/" + o.id) && conflict(o, r)) return o;
    }
    // Тот, кого этот запуск уже ждал, встал в очередь на продолжение (ответ на лист, сообщение владельца): его правки на
    // середине, он продолжает первым — иначе ведущий, которого очередь обходит раньше, вклинился бы в чужую работу.
    const prev = this.noted.get(r.id);
    const p = prev ? this.runs.get(prev) : undefined;
    if (p && p.status === "queued" && !this.permitted(r.id, "writer/" + p.id) && conflict(p, r)) return p;
    return null;
  }
}
