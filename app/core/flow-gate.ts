// Место для Workflow: во всём Jarvis одновременно идёт один. Сценарий сам поднимает до четырёх агентов, и два сценария рядом —
// уже восемь с их сборками. Место занимает перехват PreToolUse до старта (решение и запись — в одном синхронном вызове), а
// освобождает конец, который подтвердила программа, или выход процесса. На диск не пишется: после перезапуска ядра прежних
// процессов нет, и место свободно.

/** Процесс запуска. Новый процесс того же запуска — новый объект: чужой конец место не освободит. */
export interface FlowProc {
  readonly runId: string;
  /** null — движок о процессе не сказал: ждать его выхода не от кого. */
  pid: number | null;
  /** Процесс вышел. */
  out: boolean;
}

export interface FlowHolder {
  proc: FlowProc;
  runId: string;
  /** Кто занял, словами: «Название» (#/r/id). */
  who: string;
  /** Вызов инструмента, который занял место. */
  call: string;
  /** Номер задачи программы; null — сценарий ещё не стартовал (ждёт карточки). */
  task: string | null;
  /** Процесс снимают: пока он не вышел, его агенты могут работать. */
  leaving?: true;
}

export class FlowGate {
  private held: FlowHolder | null = null;
  private readonly short: () => string | null;
  /** short — почему памяти мало для Workflow, словами; null — хватает. */
  constructor(short: () => string | null = () => null) {
    this.short = short;
  }

  get holder(): FlowHolder | null {
    return this.held;
  }

  /** Занять место. Ответ — почему нельзя; null — место за этим вызовом. Повтор того же вызова сверяет только память. */
  take(proc: FlowProc, who: string, call: string): string | null {
    const h = this.held;
    if (h?.leaving) return `Workflow не запущен: во всём Jarvis одновременно идёт один, а процесс прежнего (${h.runId === proc.runId ? "твоего же" : `запуск ${h.who}`}) ещё закрывается. Попробуй снова через полминуты или сделай работу обычным ходом, без Workflow.`;
    if (h && (h.proc !== proc || h.call !== call))
      return `Workflow не запущен: во всём Jarvis одновременно идёт один, и место занял ${h.runId === proc.runId ? "твой же прежний Workflow" : `запуск ${h.who}`}. Подожди его конца и попробуй снова или сделай работу обычным ходом, без Workflow.`;
    const mem = this.short();
    if (mem) {
      if (h) this.held = null;
      return `Workflow не запущен: на машине владельца мало памяти (${mem}), а он самый тяжёлый. Сделай работу обычным ходом по частям или вернись к нему, когда память освободится.`;
    }
    this.held ??= { proc, runId: proc.runId, who, call, task: null };
    return null;
  }

  /** Программа запустила сценарий. false — место у другого: этот стартовал мимо перехвата, его надо остановить. */
  started(proc: FlowProc, who: string, call: string, task: string): boolean {
    this.held ??= { proc, runId: proc.runId, who, call, task };
    if (this.held.proc !== proc || (this.held.task !== null && this.held.task !== task)) return false;
    this.held.task = task;
    return true;
  }

  /** Вызов или задача кончились. Процесс, который снимают, освободит место только выходом. */
  ended(proc: FlowProc, id: string) {
    const h = this.held;
    if (h?.proc === proc && !h.leaving && (h.call === id || h.task === id)) this.held = null;
  }

  /** Процесс снимают или он теряется: место — после его выхода (gone). */
  leave(proc: FlowProc) {
    if (this.held?.proc !== proc) return;
    if (proc.out || proc.pid === null) this.held = null;
    else this.held.leaving = true;
  }

  /** Процесс вышел. */
  gone(proc: FlowProc) {
    if (this.held?.proc === proc) this.held = null;
  }
}
