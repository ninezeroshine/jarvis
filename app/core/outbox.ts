// На диске — одна запись на версию отчёта. Неподтверждённая попытка не попадает в очередь
// старого ядра при откате: поле reports предназначено только для ещё не отправленных.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { readJson, writeAtomic } from "./files.ts";
import { maskDeep } from "./redact.ts";
import type { Report } from "./lead.ts";

export type Boxed = { lead: string; report: Report };
type Receipt = { id: string; attempt: string; state: "reviewed" | "confirmed"; run: string; item: string };

function validBox(value: unknown): value is Boxed {
  const b = value as Boxed | null;
  const r = b?.report;
  return typeof b?.lead === "string" && !!b.lead && !!r && typeof r.id === "string" && !!r.id &&
    typeof r.body === "string" && typeof r.title === "string" && typeof r.from === "string" && Number.isFinite(r.at) &&
    (!r.shown || (typeof r.shown.run === "string" && typeof r.shown.id === "string")) &&
    (r.delivery === undefined || r.delivery === "pending" ||
      (["sending", "accepted", "uncertain", "interrupted"].includes(r.delivery) && !!r.shown && typeof r.attempt === "string" && !!r.attempt));
}

export class Outbox {
  private list: Boxed[] = [];
  private receipts: Receipt[] = [];
  private readonly file: string | null;
  readonly problem?: string;

  constructor(file: string | null) {
    this.file = file;
    if (!file || !fs.existsSync(file)) return;
    try {
      const raw = readJson(file) as { reports: unknown[]; inFlight?: unknown[]; receipts?: Receipt[] };
      if (!Array.isArray(raw?.reports) || (raw.inFlight !== undefined && !Array.isArray(raw.inFlight))) throw new Error();
      const live = raw.inFlight ?? [];
      const list = [...raw.reports, ...live];
      if (!list.every(validBox) || new Set(list.map((b) => b.report.id)).size !== list.length) throw new Error();
      // Битое состояние попытки нельзя принимать за старую, ещё не отправленную очередь.
      if (list.some(({ report: r }, i) => {
        const pending = r.delivery === undefined || r.delivery === "pending";
        return pending !== (i < raw.reports.length) || (pending && !!r.attempt);
      })) throw new Error();
      const receipts = raw.receipts ?? [];
      if (!Array.isArray(receipts) || !receipts.every((r) => r && typeof r.id === "string" && typeof r.attempt === "string" &&
        typeof r.run === "string" && typeof r.item === "string" && ["reviewed", "confirmed"].includes(r.state))) throw new Error();
      if (list.some(({ report }) => receipts.some((r) => r.id === report.id))) throw new Error();
      this.receipts = receipts.slice(-512);
      this.list = list;
    } catch {
      const copy = file + ".damaged-" + randomUUID();
      // Нельзя открыть пустой ящик поверх единственного экземпляра старого.
      try {
        fs.copyFileSync(file, copy, fs.constants.COPYFILE_EXCL);
      } catch {
        throw new Error("Ящик отчётов повреждён или недоступен. Не удалось сохранить его исходник. Запись остановлена.");
      }
      this.problem = `Ящик отчётов повреждён. Исходник сохранён рядом в ${path.basename(copy)}. Сверь отчёты вручную до повторных действий.`;
    }
  }

  all(): readonly Boxed[] {
    return this.list;
  }

  recent(): readonly Receipt[] {
    return this.receipts;
  }

  /** Пачка меняется целиком. Сначала атомарная запись, затем смена состояния в памяти. */
  put(lead: string, ...reports: Report[]) {
    const next = this.list.slice();
    for (const { restored: _r, ...report } of reports) {
      if (this.receipts.some((r) => r.id === report.id)) continue;
      const at = next.findIndex((b) => b.report.id === report.id);
      if (at >= 0) next[at] = { lead, report };
      else next.push({ lead, report });
    }
    this.save(next, this.receipts);
  }

  /** Конец разбора фиксируется с идентификатором попытки, даже если журнал запуска ещё не сброшен. */
  drop(ids: readonly string[], state?: Receipt["state"]) {
    const next = this.list.filter((b) => !ids.includes(b.report.id));
    if (this.list.length === next.length) return;
    const receipts = this.receipts.slice();
    if (state) for (const { report: r } of this.list) {
      if (ids.includes(r.id) && r.shown && r.attempt) receipts.push({ id: r.id, attempt: r.attempt, state, run: r.shown.run, item: r.shown.id });
    }
    this.save(next, receipts.slice(-512));
  }

  private save(list: Boxed[], receipts: Receipt[]) {
    if (this.file) {
      const reports: Boxed[] = [], inFlight: Boxed[] = [];
      for (const b of list) (b.report.delivery && b.report.delivery !== "pending" ? inFlight : reports).push(b);
      writeAtomic(this.file, JSON.stringify(maskDeep({ reports, inFlight, receipts })));
    }
    this.list = list;
    this.receipts = receipts;
  }
}
