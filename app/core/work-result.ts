// Состояние исполнения и приёмка независимы. Успех процесса сам по себе ничего не подтверждает.
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import fs from "node:fs";
import { versionOf } from "./claim.ts";
import { fail } from "./errors.ts";
import { insideDir, placeKey } from "./paths.ts";
import type { Run } from "./runner.ts";
import { ReviewChanges } from "./review-changes.ts";

import { labels, type WorkResult, type WorkState, type Evidence } from "./work-types.ts";
interface Saved {
  changes?: ReturnType<ReviewChanges["snapshot"]>;
  files: string[];
  history: WorkResult[];
}

const check = /^(?:(?:npm|pnpm|yarn)(?:\.cmd)? (?:run )?(?:test|check|build|lint|typecheck)|(?:python(?:3)? -m )?pytest|cargo test|go test \.\/\.\.\.|node --test|tsc --noEmit)$/;
const cmd = (text: string) => text.trim().replace(/^`([^`]+)`$/, "$1").replace(/\s+/g, " ");
const changed = "Изменились требования или файлы. Подтверди результат для новой версии.";
const safe = (file: unknown): file is string => typeof file === "string" && !!file && file.length < 640 && !path.isAbsolute(file) && !file.split(/[\\/]/).includes("..");
const hash = (s: string) => createHash("sha256").update(s).digest("hex");

export class WorkReview {
  readonly changes = new ReviewChanges();
  private tracked = new Set<string>();
  private pending = new Map<string, Omit<Evidence, "ok" | "at">>();
  private evidence = new Map<string, Evidence>();
  private history: WorkResult[] = [];
  private overflow = false;
  private generation = 0;
  private lastRead?: { at: number; revision: string };
  /** Прошлое состояние отслеживаемых файлов — только для показа (fingerprint без fresh). */
  private readonly seen = new Map<string, { key: string; state: string }>();

  private watch(r: Run, raw: string) {
    const file = path.relative(r.cwd, path.resolve(r.cwd, raw));
    if (!safe(file) || !insideDir(placeKey(path.resolve(r.cwd, file)), placeKey(r.cwd))) { this.overflow = true; return; }
    if (this.tracked.size >= 64 && !this.tracked.has(file)) { this.overflow = true; return; }
    if (!this.tracked.has(file)) { this.tracked.add(file); this.lastRead = undefined; }
  }

  /**
   * Подпись файлов работы. Для показа (список запусков собирается на каждое событие) сверяются метки файла, содержимое
   * читается, только когда они сменились; fresh — итог и приёмка — всё читает заново.
   */
  private fingerprint(r: Run, fresh = false) {
    const now = Date.now();
    if (!fresh && this.lastRead && now - this.lastRead.at < 1500) return this.lastRead.revision;
    if (fresh) this.seen.clear();
    let root: string | undefined;
    const marks = [...this.tracked].sort().map(f => {
      const was = this.seen.get(f);
      const file = was?.key ?? placeKey(path.resolve(r.cwd, f));
      const state = was ? versionOf(file, was.state) : insideDir(file, root ??= placeKey(r.cwd)) ? versionOf(file) : "unknown";
      if (state === "unknown") this.overflow = true;
      else this.seen.set(f, { key: file, state });
      return file + "=" + state;
    });
    const revision = hash(JSON.stringify([r.id, this.generation, marks]));
    this.lastRead = { at: now, revision };
    return revision;
  }

  start(r: Run, id: string, name: string, input: Record<string, unknown> = {}) {
    if (r.kind !== "worker") return;
    if (/^(?:Write|Edit|NotebookEdit|MultiEdit|CodexDeleteFile)$/.test(name)) {
      this.generation++;
      this.lastRead = undefined;
      const file = input.file_path ?? input.notebook_path;
      if (Array.isArray(input.file_paths) && input.file_paths.length && input.file_paths.every(f => typeof f === "string")) {
        for (const f of input.file_paths) this.watch(r, f);
      } else if (typeof file === "string") this.watch(r, file);
      else this.overflow = true;
    }
    if (!["Bash", "PowerShell"].includes(name) || typeof input.command !== "string") return;
    const command = cmd(input.command);
    if (!check.test(command) || input.run_in_background) return;
    for (const f of r.writeFiles) this.watch(r, f);
    this.pending.set(id, { tool: id, command, version: r.requirementVersion, revision: this.fingerprint(r, true) });
  }

  finish(id: string, failed: unknown, exitCode?: unknown) {
    const record = this.pending.get(id);
    if (!record) return;
    this.pending.delete(id);
    if (failed !== true && !Number.isInteger(exitCode)) return;
    this.evidence.set(record.command, { ...record, ok: failed === false && exitCode === 0, at: Date.now() });
  }

  complete(r: Run) {
    for (const file of r.writeFiles) this.watch(r, file);
    const revision = this.fingerprint(r, true);
    const version = r.requirementVersion;
    const evidence = [...this.evidence.values()].filter(e => e.version === version);
    const criteria = (r.taskState?.criteria ?? r.items.findLast(it => it.k === "spec")?.done)?.map(cmd) ?? [];
    const failed = evidence.find(e => !e.ok);
    const verified = !this.overflow && r.writeFiles.length > 0 && criteria.length > 0 &&
      r.writeFiles.every(f => {
        try {
          const info = fs.statSync(path.resolve(r.cwd, f));
          return info.isFile() && info.size <= 524288;
        } catch { return false; }
      }) &&
      criteria.every(c => evidence.some(e => e.ok && e.command === c && e.revision === revision));
    const [state, reason]: [WorkState, string] = r.bgLeft || r.agentLeft || this.pending.size
      ? ["waiting", "Фоновая работа или проверка ещё не подтвердила результат."]
      : failed ? ["failed", "Не прошла проверка " + failed.command]
      : r.softStop ? ["unchecked", "Запуск остановлен мягко. Проверь, что осталось сделать."]
      : verified ? ["verified", "Все критерии мини-ТЗ подтверждены командами на указанных файлах."]
      : ["unchecked", evidence.length ? "Проверь оставшиеся критерии и результат работы." : "Отчёт получен. Подтверждения всех критериев пока нет."];
    const out: WorkResult = { id: randomUUID(), at: Date.now(), version, state, reason, revision, evidence };
    this.history = [...this.history.slice(-19), out];
    this.pending.clear();
    this.evidence.clear();
    return out;
  }

  current(r: Run, fresh = false): WorkResult | undefined {
    const last = this.history.at(-1);
    if (!last) return;
    const confirmed = last.state === "verified" || last.state === "manual" || (last.state === "unchecked" && this.tracked.size > 0);
    if (last.version !== r.requirementVersion || ((fresh || confirmed) && this.fingerprint(r, fresh) !== last.revision))
      return { ...last, state: "stale", reason: changed };
    return last;
  }

  accept(r: Run, id: string) {
    const last = this.current(r, true);
    if (r.status !== "idle" || r.turnCut || r.openSurvey() || !last || last.id !== id || last.state !== "unchecked")
      throw fail("Итог изменился или ожидает завершения. Обнови карточку.", 409);
    last.state = "manual";
    last.reason = "Владелец принял эту версию вручную.";
    last.accepted = Date.now();
  }

  snapshot() {
    return { generation: this.generation, overflow: this.overflow, files: [...this.tracked], history: this.history, changes: this.changes.snapshot() };
  }

  restore(data: unknown) {
    const x = data as Partial<Saved & { generation: number; overflow: boolean }> | null;
    if (!x || !Array.isArray(x.history) || !Array.isArray(x.files)) return;
    this.tracked = new Set(x.files.filter(safe).slice(0, 64));
    this.changes.restore(x.changes);
    this.generation = Number.isSafeInteger(x.generation) ? x.generation! : 0;
    this.overflow = x.overflow === true;
    this.history = x.history.slice(-20).filter(v => v && Object.hasOwn(labels, v.state) && typeof v.reason === "string" &&
      typeof v.id === "string" && Number.isSafeInteger(v.version) && typeof v.revision === "string" && Array.isArray(v.evidence) &&
      v.evidence.every((e: Evidence) => e && typeof e.ok === "boolean" && typeof e.command === "string" && check.test(e.command) && typeof e.tool === "string"));
  }
}
