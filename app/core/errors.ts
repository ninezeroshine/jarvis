// Отказ с кодом ответа: слова видит владелец в панели или модель в результате инструмента, код — маршрут. Ошибка без кода —
// сбой ядра (500), и её текст наружу не уходит.

export function fail(message: string, code = 400): Error & { code: number } {
  return Object.assign(new Error(message), { code });
}

/** Код ответа отказа или null. Строковый code — это сбой файловой системы (ENOENT), а не отказ. */
export function failCode(e: unknown): number | null {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "number" && code >= 400 && code < 600 ? code : null;
}
