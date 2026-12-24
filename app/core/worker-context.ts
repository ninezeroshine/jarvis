// Составляем только часть пакета пересменки с исполнителями. В бюджете учтены метки,
// ссылки, статусы и разделители. Внешние блоки с репликами владельца не обрезаются.
import { createHash } from "node:crypto";
import type { Attachments } from "./attachments.ts";
import { HANDOFF_WORKERS_MAX, type PackWorker } from "./handoff.ts";
import { reportFrame } from "./lead.ts";
import { maskVault } from "./redact.ts";
import { squeeze, type Run } from "./runner.ts";
import { MISSING_NOTE, requirementsText, taskOf } from "./task-state.ts";

type Material = "report" | "brief";

export function fullText(store: Attachments | undefined, worker: Run, text: string, key: Material): string | null {
  if (!store || !text) return null;
  const digest = createHash("sha256").update(text).digest("hex");
  const cached = worker.taskState?.[key];
  if (cached?.digest === digest && !store.plan([cached.id]).missing.length) return cached.id;
  try {
    const meta = store.saveText(`${key === "report" ? "отчёт" : "условия"}-${worker.id}.md`, text);
    store.markSent([meta.id], worker.id);
    if (worker.taskState) worker.taskState[key] = { digest, id: meta.id };
    return meta.id;
  } catch {
    return null;
  }
}

export interface WorkerContext extends Omit<PackWorker, "text"> {
  worker: Run;
  fresh: boolean;
  separate: boolean;
  uncertain: boolean;
  specInPack: boolean;
}

export function budgetWorkers(inputs: WorkerContext[], store?: Attachments): PackWorker[] {
  let left = HANDOFF_WORKERS_MAX;
  const frame = (s: string) => reportFrame(s, "брифа и отчёта исполнителя", "история задания с источниками, последний отчёт и данные для проверки");
  const key = (w: WorkerContext) => w.worker.taskId;
  const latest = new Map<string, number>();
  for (const w of inputs) latest.set(key(w), Math.max(latest.get(key(w)) ?? 0, w.worker.requirementVersion));
  return inputs.map(({ worker: r, title, active, waits, line, fresh, separate, uncertain, specInPack }, i) => {
    // Доля оставшихся исполнителей зарезервирована заранее. Сэкономленные знаки достаются следующим.
    const cap = Math.floor(left / (inputs.length - i));
    const base = { title, active, waits };
    const finish = (line: string, text?: string): PackWorker => {
      left -= line.length + (text ? 1 + text.length : 0) + 1;
      return { ...base, line, ...(text ? { text } : {}) };
    };
    const suffix = uncertain ? " · доставка не подтверждена, сначала сверь историю, не повторяй действия"
      : separate ? " · отчёт передаётся отдельно" : "";
    const header = maskVault(line + suffix);
    const usable = cap - header.length - frame("").length - 2;
    if (usable < 280) return finish(`- #/r/${r.id} · не продолжай без проверки требований в запуске`);
    const state = taskOf(r);
    if (state.incomplete) return finish(`${header} · ${MISSING_NOTE}`);
    const current = state.version === latest.get(r.taskId);
    if (!current) return finish(`${header} · есть более новая версия задачи, не продолжай по этой`);
    const brief = maskVault(requirementsText(state, !specInPack));
    const full = separate || uncertain || r.status === "queued" ? "" : maskVault(r.reportReply());
    const ref = (text: string, k: Material) => {
      const id = fullText(store, r, text, k);
      return id ? `mcp__jarvis__attachment, id ${id}` : `полный текст только в истории #/r/${r.id}, проверь его доступность`;
    };
    let body = brief;
    if (brief.length > usable - (full ? 180 : 0)) {
      const alert = `Условия не помещаются. До продолжения прочти их полностью (${ref(brief, "brief")}). Если недоступны, запроси уточнение.`;
      const max = usable - alert.length - (full ? 180 : 0) - 1;
      // Поздние требования важнее вступления исходного брифа.
      const owner = state.requirements.filter((v) => !v.retiredBy && v.source === "owner").map((v) => v.text).join("\n");
      const summary = owner && owner.length + 20 <= max ? `Владелец: ${owner}` : max > 60 ? squeeze(brief, max) : "";
      body = [alert, summary].filter(Boolean).join("\n");
    }
    if (full) {
      const budget = usable - body.length - 1;
      const max = Math.min(fresh ? 6_000 : active ? 400 : 300, budget);
      const note = `Последний отчёт: `;
      if (full.length + note.length <= max) body += "\n" + note + full;
      else {
        const warning = `Отчёт сокращён, до приёмки проверь оригинал (${ref(full, "report")}).`;
        const space = max - warning.length - note.length - 1;
        body += "\n" + warning + (space > 60 ? "\n" + note + squeeze(full, space) : "");
      }
    }
    const framed = frame(maskVault(body));
    return framed.length <= cap - header.length - 2 ? finish(header, framed) : finish(`${header} · не продолжай без проверки полного задания`);
  });
}
