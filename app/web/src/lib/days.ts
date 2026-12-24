// Дата срока ГГГГ-ММ-ДД ↔ число дней от сегодня, по местному календарю. Без импортов: проверяется в core/check.ts.

const pad = (n: number) => String(n).padStart(2, "0");

/** Дата ГГГГ-ММ-ДД для дня календаря. */
export function isoDay(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** Разобрать ГГГГ-ММ-ДД в местную полночь; не дата календаря — null. */
export function parseIso(s: string): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim());
  if (!m) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  return d.getMonth() === Number(m[2]) - 1 && d.getDate() === Number(m[3]) ? d : null;
}

/** Сегодня + n дней. */
export function addDays(today: Date, n: number): string {
  return isoDay(new Date(today.getFullYear(), today.getMonth(), today.getDate() + n));
}

/** Дней от сегодня до даты (сегодня — 0). */
export function daysUntil(iso: string, today: Date): number | null {
  const d = parseIso(iso);
  if (!d) return null;
  return Math.round((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / 86400e3);
}

/** Поле «дней»: пусто — без срока (""), целое больше нуля — дата; иначе ошибка словами. */
export function daysToExpiry(text: string, today: Date): { value: string } | { error: string } {
  const t = text.trim();
  if (!t) return { value: "" };
  if (!/^\d+$/.test(t) || Number(t) <= 0) return { error: "Целое число дней больше нуля" };
  if (Number(t) > 36500) return { error: "Не больше 36500 дней" };
  return { value: addDays(today, Number(t)) };
}
