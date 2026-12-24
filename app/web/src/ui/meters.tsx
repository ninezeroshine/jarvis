// Приборы: поле контекста (10×10), тонкая полоса контекста, шкала рисок, недельные столбики.
import { compact, tok } from "../lib/format.ts";

function tone(pct: number): "ok" | "warn" | "hot" {
  return pct >= 90 ? "hot" : pct >= 70 ? "warn" : "ok";
}

/** Поле контекста: одна точка — 1% окна. Точки загораются по очереди при появлении. Окно неизвестно (window null) — одно число. */
export function ContextField({ tokens, window }: { tokens: number; window: number | null }) {
  if (!window)
    return (
      <div className="cfield">
        <div className="cfield-label">
          <span className="num">{tok(tokens)}</span>
        </div>
      </div>
    );
  const pct = Math.min(100, (tokens / window) * 100);
  const lit = Math.round(pct);
  const t = tone(pct);
  return (
    <div className="cfield" data-tone={t}>
      <div className="cfield-grid" role="img" aria-label={`Контекст: ${compact(tokens)} токенов, ${Math.round(pct)}% окна`}>
        {Array.from({ length: 100 }, (_, i) => (
          <span key={i} className={i < lit ? "on" : ""} style={i < lit ? { animationDelay: `${i * 7}ms` } : undefined} />
        ))}
      </div>
      <div className="cfield-label">
        <span className="num">{tok(tokens)}</span>
        <span className="faint">из {tok(window)}</span>
      </div>
    </div>
  );
}

/** Тонкая полоса контекста для списков. */
export function ContextBar({ tokens, window }: { tokens: number | null; window: number | null }) {
  if (!tokens || !window) return <span className="cbar cbar-empty" aria-hidden />;
  const pct = Math.min(100, (tokens / window) * 100);
  return (
    <span className="cbar" data-tone={tone(pct)} data-tip={`Контекст ${compact(tokens)} · ${Math.round(pct)}%`}>
      <span style={{ width: `${Math.max(3, pct)}%` }} />
    </span>
  );
}

/**
 * Шкала из рисок: заполнено used, отметка темпа pace; риски сверх темпа — янтарём. guard — порог: тонкая черта на шкале,
 * риски за ней — кораллом. small — строка прибора в узкой колонке.
 */
/** marks — пороги будильников ведущих на этом окне (%): янтарные черты рядом с коралловой чертой порога ядра. */
export function TickMeter({ used, pace, ticks = 60, guard = null, small = false, marks = [] }: { used: number; pace: number | null; ticks?: number; guard?: number | null; small?: boolean; marks?: readonly number[] }) {
  const u = Math.round((Math.min(100, used) / 100) * ticks);
  const p = pace === null ? null : Math.round((Math.min(100, pace) / 100) * ticks);
  const g = guard === null ? null : Math.round((Math.min(100, guard) / 100) * ticks);
  const label = `Использовано ${Math.round(used)}%${pace !== null ? `, по темпу ${Math.round(pace)}%` : ""}${guard !== null ? `, порог ${guard}%` : ""}${marks.length ? `, будильник на ${marks.join(" и ")}%` : ""}`;
  return (
    <div className={`ticks${small ? " is-sm" : ""}`} role="img" aria-label={label}>
      {Array.from({ length: ticks }, (_, i) => {
        const on = i < u;
        const hot = on && g !== null && i >= g;
        const over = on && !hot && p !== null && i >= p;
        return <span key={i} className={`${on ? "on" : ""} ${over ? "over" : ""} ${hot ? "hot" : ""} ${p === i ? "pace" : ""}`} style={on ? { transitionDelay: `${i * (small ? 12 : 8)}ms` } : undefined} />;
      })}
      {p !== null && <span className="ticks-pace" style={{ left: `${(p / ticks) * 100}%` }} />}
      {g !== null && g < ticks && <span className="ticks-guard" style={{ left: `calc(${(g / ticks) * 100}% - 1px)` }} />}
      {marks.map((m) => (
        <span key={m} className="ticks-guard ticks-alarm" style={{ left: `calc(${(Math.round((Math.min(100, m) / 100) * ticks) / ticks) * 100}% - 1px)` }} />
      ))}
    </div>
  );
}

/** Двенадцать недель активности проекта: столбики из точек. */
export function Weeks({ weeks }: { weeks: number[] }) {
  const max = Math.max(1, ...weeks);
  return (
    <span className="weeks" aria-label="Активность за 12 недель">
      {weeks.map((w, i) => (
        <span key={i} style={{ height: `${w ? Math.max(14, (w / max) * 100) : 6}%` }} className={w ? "on" : ""} />
      ))}
    </span>
  );
}
