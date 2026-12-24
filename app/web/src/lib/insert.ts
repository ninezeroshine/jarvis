// Вставка продиктованного текста и цитаты в поле ввода. Без DOM: проверяется в core/check.ts.

/**
 * Дописать цитату в конец поля: набранное остаётся, между ним и цитатой — пустая строка, после цитаты — пустая строка
 * (иначе следующий абзац markdown склеит с цитатой) и курсор. Две цитаты подряд не сливаются в одну.
 */
export function appendQuote(value: string, quote: string): { value: string; caret: number } {
  const head = value.trim() ? `${value.replace(/\s+$/, "")}\n\n` : "";
  const next = `${head}${quote}\n\n`;
  return { value: next, caret: next.length };
}

/**
 * Вставить текст в позицию курсора. Набранное не затирается; пробел по краям ставится сам, когда вставка
 * примыкает к слову, и не ставится у начала строки, открывающей скобки и перед знаком препинания.
 * Возвращает новое значение и место курсора сразу после вставки.
 */
export function insertAt(value: string, at: number, addition: string): { value: string; caret: number } {
  const pos = Math.max(0, Math.min(value.length, Math.trunc(at) || 0));
  const add = addition.trim();
  if (!add) return { value, caret: pos };
  const before = value.slice(0, pos);
  const after = value.slice(pos);
  const lead = before && !/[\s([{«"'„“-]$/.test(before) ? " " : "";
  const trail = after && !/^[\s.,;:!?)\]}»"'…]/.test(after) ? " " : "";
  const head = before + lead + add;
  return { value: head + trail + after, caret: head.length };
}
