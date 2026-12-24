// Ответ служебного вызова (Engine.ask) одним JSON-объектом — для программ, которые схему ответа сами не держат: просьба в
// тексте и терпимый разбор. Модель любит обернуть ответ в ограждение кода или добавить фразу до и после него.

/** Просьба ответить объектом по схеме: последними строками запроса. */
export const jsonRequest = (schema: object) => `Ответь одним JSON-объектом по этой схеме, без пояснений и без ограждения кода:\n${JSON.stringify(schema)}`;

/** Конец скобки, открытой в start; скобки внутри строк не считаются. -1 — ответ оборван на полуслове. */
function closing(text: string, start: number): number {
  let depth = 0;
  let quoted = false;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === "\\") i++;
      else if (c === '"') quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === "{" || c === "[") depth++;
    else if ((c === "}" || c === "]") && --depth === 0) return i;
  }
  return -1;
}

/**
 * Первый целый JSON-объект в тексте. Скобки, которые не разобрались или оказались массивом, пропускаются целиком: объект из
 * середины испорченного ответа ответом не считается. Объекта нет — ошибка: выдумывать нечего.
 */
export function jsonObject(text: string): Record<string, unknown> {
  for (let i = text.search(/[{[]/); i >= 0; ) {
    const end = closing(text, i);
    if (end < 0) break;
    try {
      const v: unknown = JSON.parse(text.slice(i, end + 1));
      if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {
      // не JSON: скобки в обычной фразе
    }
    const next = text.slice(end + 1).search(/[{[]/);
    i = next < 0 ? -1 : end + 1 + next;
  }
  throw new Error("модель ответила не JSON-объектом");
}
