// Квота подписок: что закрыто отказом по лимиту и до какого времени, и свеж ли замер процента. Чистый модуль без
// Node: свежесть замера считает и панель (web/src/lib/derive.ts) той же функцией, что ядро.
//
// Сигнал квоты (QuotaSignal) даёт адаптер движка (у Claude Code — rate_limit_event, core/engines/claude.ts), его
// протокол ядро не разбирает. Состояние блокировок живёт в памяти ядра: после перезапуска его нет до первого отказа,
// который стоит ноль (ядро само ничего не запускает).

/** Окна, длину которых ядро знает: по ней замер без срока сброса считается свежим. Незнакомое окно — подпись как есть, длины нет. */
export const QUOTA_WINDOWS: Record<string, { label: string; ms: number }> = {
  "5h": { label: "5 часов", ms: 5 * 3600e3 },
  weekly: { label: "неделя", ms: 7 * 24 * 3600e3 },
};

/**
 * Замер доказуемо из нынешнего окна: срок сброса ещё не наступил и замер сделан после начала этого окна (срок минус
 * длина окна), либо срока нет, но с замера прошло меньше длины окна. Иначе нынешний процент неизвестен: замер
 * показывается как старый, порог по нему не действует. Срок у недельного окна Claude — ближайший будущий (readLimits
 * сдвигает прошедший на неделю): 97 % прошлой недели после сброса здесь — несвежий замер.
 */
export function readingFresh(r: { window: string; at: number; resetsAt: number | null }, now = Date.now()): boolean {
  const len = QUOTA_WINDOWS[r.window]?.ms;
  if (r.resetsAt) return now < r.resetsAt && (!len || r.at >= r.resetsAt - len);
  return !!len && now - r.at < len;
}

/** Окно лимита в сигнале. id — «5h», «weekly» или имя окна у программы; own — имя своего лимита модели, если окно его. */
export interface QuotaWindow {
  id: string;
  own?: string;
  /** Израсходовано, 0..100; null — программа процента не прислала. */
  usedPct: number | null;
  resetsAtMs: number | null;
  rejected: boolean;
}

/**
 * Что программа сказала о квоте в ходе запуска. rejected — запрос отклонён; scope — что отклонено: вся подписка или
 * свой лимит модели; untilMs — сброс отклонённого окна, null — срок неизвестен. Отклонённое окно при разрешённом
 * запросе подписку не закрывает; своё окно модели со статусом «отклонено» закрывает только эту модель.
 */
export interface QuotaSignal {
  rejected: boolean;
  scope: "all" | { own: string };
  untilMs: number | null;
  windows: QuotaWindow[];
}

/** Отказ без срока: 15 минут, каждый следующий такой же отказ после пробуждения — вдвое дольше, не больше часа. */
export const BACKOFF_MS = 15 * 60e3;
export const BACKOFF_MAX_MS = 60 * 60e3;

type Block = { until: number; streak: number };

/**
 * Блокировки по квоте: движок целиком (ключ — id движка) и свой лимит модели (ключ — движок и имя лимита). now —
 * подмена часов в проверках.
 */
export class Quota {
  private engines = new Map<string, Block>();
  private owns = new Map<string, Block>();
  private readonly now: () => number;
  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /**
   * Принять сигнал движка engine. Возвращает true, если блокировка снята (разрешённый запрос после отказа):
   * ждущих старта пора отпустить.
   */
  apply(engine: string, s: QuotaSignal): boolean {
    let lifted = false;
    const own = s.scope === "all" ? null : s.scope.own;
    if (s.rejected && own) this.close(this.owns, ownKey(engine, own), s.untilMs);
    else if (s.rejected) this.close(this.engines, engine, s.untilMs);
    else {
      // Запрос прошёл: подписка отвечает, прежний отказ (в том числе угаданный срок) больше не держит
      lifted = this.active(this.engines.get(engine));
      this.engines.delete(engine);
    }
    for (const w of s.windows) {
      if (!w.own) continue;
      const key = ownKey(engine, w.own);
      // Окно своего лимита приходит и в поток запуска на другой модели той же подписки (её консультант тратит этот лимит)
      if (w.rejected) {
        if (!(s.rejected && own === w.own)) this.close(this.owns, key, w.resetsAtMs);
      } else if (this.owns.has(key)) {
        lifted ||= this.active(this.owns.get(key));
        this.owns.delete(key);
      }
    }
    return lifted;
  }

  /** До какого времени закрыт движок; 0 — открыт. */
  engineUntil(engine: string): number {
    const b = this.engines.get(engine);
    return this.active(b) ? b!.until : 0;
  }

  /** До какого времени закрыт свой лимит модели; 0 — открыт. */
  ownUntil(engine: string, own: string): number {
    const b = this.owns.get(ownKey(engine, own));
    return this.active(b) ? b!.until : 0;
  }

  /** Закрыт ли запуск на модели движка engine со своим лимитом own (null — у модели его нет). */
  blocked(engine: string, own: string | null): boolean {
    return !!this.engineUntil(engine) || (!!own && !!this.ownUntil(engine, own));
  }

  /** Когда модель снова откроется: позднее из действующих блокировок; null — открыта. */
  wakeAt(engine: string, own: string | null): number | null {
    const at = Math.max(this.engineUntil(engine), own ? this.ownUntil(engine, own) : 0);
    return at || null;
  }

  /** Поставить или снять (until 0) блокировку движка без сигнала: для проверок. */
  set(engine: string, until: number) {
    if (until) this.engines.set(engine, { until, streak: 0 });
    else this.engines.delete(engine);
  }

  private active(b: Block | undefined): boolean {
    return !!b && this.now() < b.until;
  }

  /**
   * Закрыть до срока. Срок события — как есть: он новее прежнего. Срока нет или он уже прошёл — отступ: 15 минут,
   * потом вдвое, до часа; отказ без срока, пока идёт прежняя блокировка (несколько событий одного хода), её не меняет.
   */
  private close(map: Map<string, Block>, key: string, untilMs: number | null) {
    const now = this.now();
    if (untilMs && untilMs > now) return void map.set(key, { until: untilMs, streak: 0 });
    const prev = map.get(key);
    if (prev && now < prev.until) return;
    const streak = (prev?.streak ?? 0) + 1;
    map.set(key, { until: now + Math.min(BACKOFF_MAX_MS, BACKOFF_MS * 2 ** (streak - 1)), streak });
  }
}

const ownKey = (engine: string, own: string) => `${engine}\n${own.toLowerCase()}`;
