// Сведения о правках живут столько же, сколько журнал запуска. Лента обрезается независимо.
import path from "node:path";
import type { ChangesView } from "./changes-types.ts";
import type { Changes } from "./changes.ts";
import { placeKey } from "./paths.ts";
import { resultPatch } from "./step-diff.ts";
import { gitRoot } from "./owned.ts";
import { isSecretPath, isVaultPath } from "./policy.ts";
import { redact } from "./redact.ts";
import type { Run } from "./runner.ts";

const PATCH_LIMIT = 24_000;
const edit = /^(Write|Edit|NotebookEdit|MultiEdit|CodexDeleteFile)$/;
type SavedChanges = { parts: { file: string; moved?: string; body: string; step?: string }[]; cut: boolean; missing: boolean };

export class ReviewChanges {
  private pending = new Map<string, string>();
  private parts: SavedChanges["parts"] = [];
  // PostToolUse может прийти до ответа инструмента. Равенство байтов важнее его слов о записи.
  private same = new Map<string, Set<string>>();
  unchanged(call: string, key: string) {
    const id = call.replace(/#\d+$/, "");
    const files = this.same.get(id) ?? new Set<string>();
    this.same.set(id, files.add(key));
  }
  clearUnchanged() { this.same.clear(); }

  private size = 0;
  private cut = false;
  private missing = false;

  start(id: string, name: string, input: Record<string, unknown> = {}) {
    const file = input.file_path ?? input.notebook_path;
    if (edit.test(name) && typeof file === "string") this.pending.set(id, file);
  }

  finish(r: Run, id: string, failed: boolean, result: unknown, patch: string | null, journal?: Changes) {
    const pending = this.pending.get(id);
    this.pending.delete(id);
    const same = this.same.get(id);
    this.same.delete(id);
    if (failed || pending === undefined) return;
    const files = (result as { files?: { path?: string; moved?: string; cut?: boolean; before?: string; after?: string }[] } | null)?.files;
    // Снимки разбора приоритетны. Только у вызова без снимков оставляем запасной дифф до обрезки ленты.
    let allSame = true;
    const save = (name: string, moved: string | undefined, body: string | null, cut = false) => {
      const file = path.resolve(r.cwd, name);
      const to = moved ? path.resolve(r.cwd, moved) : undefined;
      if (!to && same?.has(placeKey(file))) return;
      allSame = false;
      if (journal?.touched(r.id, placeKey(to ?? file))) return;
      if ([file, to].some(p => p && (redact(p) !== p || isSecretPath(p) || isVaultPath(p)))) {
        this.missing = true;
        return;
      }
      const text = body ? redact(body) : "";
      const kept = text.slice(0, PATCH_LIMIT - this.size);
      this.size += kept.length;
      this.missing ||= !body;
      const clipped = cut || kept.length < text.length;
      this.cut ||= clipped;
      this.parts.push({ file, ...(to ? { moved: to } : {}), body: kept, ...(clipped ? { step: id } : {}) });
    };
    if (Array.isArray(files) && files.length) {
      for (const f of files) {
        if (typeof f?.path !== "string" || !f.path) { this.missing = true; continue; }
        if (!f.moved && !f.cut && typeof f.before === "string" && f.before === f.after) continue;
        save(f.path, typeof f.moved === "string" ? f.moved : undefined, resultPatch({ files: [f] }), !!f.cut);
      }
    } else if (pending) save(pending, undefined, patch);
    else this.missing = true;
    return allSame;
  }

  snapshot(): SavedChanges {
    return { parts: this.parts.slice(), cut: this.cut, missing: this.missing };
  }

  restore(data?: SavedChanges) {
    if (!Array.isArray(data?.parts)) return;
    this.size = 0;
    this.parts = data.parts.flatMap(p => {
      if (typeof p?.file !== "string" || !path.isAbsolute(p.file) || typeof p.body !== "string" ||
          (p.moved !== undefined && (typeof p.moved !== "string" || !path.isAbsolute(p.moved)))) return [];
      const body = p.body.slice(0, PATCH_LIMIT - this.size);
      this.size += body.length;
      return [{ ...p, body }];
    });
    this.cut = data.cut === true;
    this.missing = data.missing === true;
  }
}

export function changeBrief(r: Run, view: ChangesView) {
  const saved = r.review.changes.snapshot();
  const paths = new Set<string>();
  let patch = "";
  for (const f of view.files) {
    const names = [...(f.from ? [path.resolve(r.cwd, f.from)] : []), f.full];
    if (f.hidden || names.some(p => redact(p) !== p || isSecretPath(p))) {
      saved.missing = true;
      continue;
    }
    for (const file of names) paths.add(file);
    if (!f.hunks.length || f.notes.length) saved.missing = true;
    if (f.step) saved.cut = true;
    if (patch.length < PATCH_LIMIT) patch += "\n" + names.join("\n") + "\n";
    for (const h of f.hunks) {
      if (h.cut) saved.cut = true;
      if (patch.length >= PATCH_LIMIT) { saved.cut = true; break; }
      const old = h.lines.find(l => l.old)?.old ?? 0;
      const now = h.lines.find(l => l.now)?.now ?? 0;
      patch += `@@ -${old} +${now} @@\n` + h.lines.map(l => l.op + l.text).join("\n") + "\n";
    }
  }
  const recorded = new Set([...paths].map(p => placeKey(p)));
  const declared = r.writeFiles.filter(p => !recorded.has(placeKey(path.resolve(r.cwd, p))));
  const groups = new Map<string, string[]>();
  for (const file of paths) {
    const root = gitRoot(path.dirname(file)) ?? r.cwd;
    const list = groups.get(root) ?? [];
    list.push(path.relative(root, file));
    groups.set(root, list);
  }
  return {
    has: paths.size > 0 || r.writeFiles.length > 0,
    text: [
      ...[...groups].map(([root, names]) => "Корень рабочей копии " + root + "\n" + names.join("\n")),
      ...(declared.length ? ["Заявленные файлы в " + r.cwd, ...declared] : []),
      patch && "Дифф из разбора изменений\n" + patch.slice(0, PATCH_LIMIT),
      (saved.cut || patch.length > PATCH_LIMIT) && "Дифф обрезан по размеру. Проверь полные файлы.",
      (!patch || saved.missing || view.notes.length) && "Список или дифф неполный. Не разрешай вливать без проверки всех изменений.",
    ].filter(Boolean).join("\n"),
  };
}
