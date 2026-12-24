// Уборка общей памяти кодом и пакет пересменки ведущего: когда убирать, что из уборки попросить у старшего и что новый
// разговор узнаёт о прошлом. Сами правила — в core/memory.ts и core/handoff.ts, модель здесь не зовётся.
import fs from "node:fs";
import type { Attachments } from "./attachments.ts";
import { handoffPack, movedItems, type Pack } from "./handoff.ts";
import type { Lead } from "./lead.ts";
import type { Leads } from "./leads.ts";
import { readThread, threadPath, tidyMemory, tidyPrompt, type Tidy } from "./memory.ts";
import { maskVault } from "./redact.ts";
import { addressee, plainTitle, savedFor } from "./review.ts";
import { roleLabel, stopWords, type Run } from "./runner.ts";
import { localDate } from "./schedule.ts";
import * as tasks from "./tasks.ts";
import { budgetWorkers } from "./worker-context.ts";

/** Сколько закончивших исполнителей прошлого разговора называет пакет пересменки (работающие — все). */
const HANDOFF_DONE = 12;

/** Что уборке и пакету пересменки нужно от ядра управления. */
export interface TidyHost {
  /** Папка памяти; нет — уборки нет и пакет собирается без задач и нити. */
  agentDir?: string;
  attachments?: Attachments;
  leads: Pick<Leads, "list">;
  tasksFile(): string | null;
  /** Список задач изменился: снимок уходит панели. */
  emitTasks(list: ReturnType<typeof tasks.list>): void;
  /** Будильники ведущего строками для пакета. */
  alarms(lead: string): string[];
  /** Почему запуск ждёт старта; пусто — не ждёт. */
  waitWords(run: Run): string;
  projectName(run: Run): string;
}

export class TidyDesk {
  /** День последней уборки памяти кодом (локальная дата): первый ход дня у любого ведущего убирает снова. */
  tidyDay = "";
  /** Что код коротким не оставил и о чём ещё не попросили старшего: доедет с его ближайшим ходом. */
  private memoryAsk: Tidy | null = null;
  private readonly h: TidyHost;

  constructor(host: TidyHost) {
    this.h = host;
  }

  /** Уборка перед ходом записи тёплой пересменки Джарвиса: её итог идёт просьбой в сообщение пересменки. */
  tidyNow(): Tidy | null {
    return this.memoryTidy();
  }

  /**
   * Уборка общей памяти кодом, без модели (core/memory.ts): задачи, перенос страниц в три слоя, хроника. Только там,
   * где ядру назвали папку памяти: в проверках без неё файлы не трогаются.
   */
  private memoryTidy(): Tidy | null {
    if (!this.h.agentDir) return null;
    this.tidyDay = localDate();
    const tidy = tidyMemory(this.h.agentDir);
    if (tidy.tasksRemoved || tidy.tasksStamped) this.h.emitTasks(tasks.list());
    if (tidy.asks.length || tidy.errors.length) this.memoryAsk = tidy;
    return tidy;
  }

  /** Просьба старшему по итогам уборки; с tasks — и строка об убранных задачах (только в пакете пересменки). */
  private takeMemoryAsk(tidy: Tidy | null, tasksLine = false): string {
    const t = tidy ?? this.memoryAsk;
    this.memoryAsk = null;
    return tidyPrompt(t ? { ...t, tasksRemoved: tasksLine ? t.tasksRemoved : 0 } : null);
  }

  /** Первый ход дня у любого ведущего — уборка кодом; просьбу о том, что код не сократил, получает старший. */
  dailyTidy(lead: Lead): string {
    if (this.h.agentDir && this.tidyDay !== localDate()) this.memoryTidy();
    return lead.senior && this.memoryAsk ? this.takeMemoryAsk(null) : "";
  }

  /**
   * Пакет переноса для пересменки ведущего (core/handoff.ts): лента прошлого разговора плюс то, что знает только ядро —
   * исполнители ведущего (по полю lead, не по parentRunId), его «Жду», сохранённый и отправленный разбор. Тексты
   * исполнителей — в рамке (reportFrame), весь пакет — через maskVault до записи в ленту и carry. Модель не зовётся.
   */
  handoffPackFor(lead: Lead, old: Run, o: { why: "auto" | "manual"; trigger: "owner" | "report"; brief?: string; program?: string }): Pack {
    const live = (r: Run) => lead.unfinished(r);
    // Исполнители, которых запустил какой-то разговор ведущего: ручные сессии владельца и запуски обхода — не его работа
    const all = lead.workers().filter((r) => r.parentRunId).sort((a, b) => a.createdAt - b.createdAt);
    const active = all.filter(live);
    // Закончившие из прошлого разговора — последние HANDOFF_DONE: остальные видны в истории запусков
    const done = all.filter((r) => !live(r) && r.parentRunId === old.id).slice(-HANDOFF_DONE);
    // Учитываем и старые короткие брифы. Свежим отчётам даём больше места внутри общей сметы.
    const lastOwner = old.items.findLast((x) => x.k === "user")?.t ?? 0;
    const liveRuns = active.map((r) => r.id);
    const specs = movedItems(old.items, liveRuns).specs;
    const reports = old.items.filter((x) => x.k === "report");
    const latest = new Map(reports.map((x) => [x.from, x]));
    const moved = new Set<string>();
    const workers = budgetWorkers([...done, ...active]
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((r) => {
        const sheet = r.openSurvey();
        const wait = r.status === "waiting" ? r.pendingSummary() : null;
        const queued = this.h.waitWords(r);
        const state = sheet
          ? `ждёт ответов владельца на свой опрос «${sheet.title}»`
          : wait
            ? `ждёт клика владельца: ${wait}`
            : ({ working: "работает", queued: `ждёт старта${queued ? ` (${queued})` : ""}`, waiting: "ждёт клика владельца", idle: "закончил", stopped: "остановлен", error: "ошибка" } as Record<string, string>)[r.status] ?? r.status;
        const spec = r.items.find((x) => x.k === "spec")?.id;
        const line = `- #/r/${r.id} · ${this.h.projectName(r)} · «${r.title}» · ${roleLabel(r.role ?? "work")} · ${state}${stopWords(r)}${spec ? ` · мини-ТЗ ${spec}` : ""}`;
        const last = latest.get(r.id);
        const result = r.items.findLast((x) => x.k === "result");
        const same = last && result && last.t >= result.t;
        if (same && r.reportReply() && !lead.hasPendingReport(r.id)) moved.add(last.id);
        return {
          line,
          title: r.title,
          active: r.status === "working" || r.status === "queued",
          waits: r.status === "waiting" || !!sheet,
          worker: r,
          fresh: r.createdAt > lastOwner || r.updatedAt > lastOwner,
          separate: lead.hasPendingReport(r.id),
          uncertain: !!last && (last.delivery === "sending" || last.delivery === "uncertain" || last.delivery === "interrupted"),
          specInPack: specs.some((s) => s.id === spec),
        };
      }), this.h.attachments);
    for (const worker of [...done, ...active]) {
      for (const ref of [worker.taskState?.brief, worker.taskState?.report])
        if (ref && workers.some((w) => w.text?.includes(ref.id))) old.attachmentIds.add(ref.id);
    }
    const items = old.items.filter((x) => x.k !== "report" || (!lead.willDeliverReport(x.reportId ?? "") && !moved.has(x.id)
      && x.delivery !== "sending" && x.delivery !== "uncertain" && x.delivery !== "interrupted"));
    const file = this.h.tasksFile();
    let waiting: string[] = [];
    let saved = 0;
    let sent = 0;
    let sentCut = 0;
    // Уборка памяти кодом при любой пересменке старшего: задачи, перенос страниц в три слоя, хроника; что код не сократил —
    // просьбой в пакете
    const memory = lead.senior ? this.takeMemoryAsk(this.memoryTidy(), true) : "";
    if (file && fs.existsSync(file)) {
      const leadsNow = this.h.leads.list();
      waiting = tasks
        .parse(fs.readFileSync(file, "utf8"))
        .filter((t) => t.section === "Жду" && !t.done && addressee(t.author, leadsNow).id === lead.id)
        .map((t) => plainTitle(t.title));
      saved = savedFor(tasks.readSaved(file), lead.id, leadsNow.map((l) => l.id)).items.length;
      const marks = tasks.readSent(file).filter((m) => m.lead === lead.id);
      sent = marks.filter((m) => !m.cut).length;
      sentCut = marks.length - sent;
    }
    // Нить ведущего: свежая (записана в прошлом разговоре) встаёт в начало пакета и несёт ходы до своей записи
    const thread = this.h.agentDir ? readThread(this.h.agentDir, lead.id) : undefined;
    const pack = handoffPack({
      why: o.why, trigger: o.trigger, from: old.id, ctx: old.ctx, items, ...(o.brief ? { brief: o.brief } : {}), ...(o.program ? { program: o.program } : {}), workers, waiting, saved, sent, sentCut, memory,
      liveRuns,
      ...(thread !== undefined ? { thread: thread && { ...thread, file: threadPath(lead.id) } } : {}),
      alarms: this.h.alarms(lead.id),
    });
    return { ...pack, text: maskVault(pack.text), summary: maskVault(pack.summary), points: pack.points.map(maskVault), said: pack.said.map(maskVault) };
  }
}
