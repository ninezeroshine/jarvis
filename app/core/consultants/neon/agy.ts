// Поток одноразового вызова Antigravity CLI (режим -p, формат stream-json): сообщение на вход и разбор событий.
// Сам запуск программы — общий, в core/antigravity/program.ts. Про вопросы, запреты и проекты этот файл не знает.
//
// Сверено 2026-11-22 на agy 1.5.14 и по antigravity.google/docs (cli/headless):
// - вход со stdin читается только в формате stream-json: строка {"event":"user","message":{"content":"…"}};
//   обычный текст в stdin вместе с -p до модели не доходит;
// - первое событие — {"event":"init","conversation_id":"…"}, последнее — {"event":"result","result":{conversation_id,
//   status, response, error, denied_actions, usage}}; usage — только токены, остатка лимита в нём нет. Поля usage по
//   документации (сверено 2026-11-24, живого вызова ради этого не было): input_tokens, output_tokens, thinking_tokens,
//   cache_read_tokens, total_tokens;
// - вызов инструмента — событие step_update с step_type "tool": tool_info.parameters.Path и tool_info.error.message;
//   у завершённого шага state "DONE" и имя в tool_name (read_file), у отклонённого — "ERROR";
// - с флагом --json-schema <файл> итог несёт поле structured_output — объект по схеме; response при этом
//   та же структура текстом. Работает вместе со stream-json и режимом plan (проба 2026-11-22, фаза 0 черновиков).

/** Одно сообщение для stdin в формате stream-json. */
export const userLine = (text: string) => `${JSON.stringify({ event: "user", message: { content: text } })}\n`;

export interface AgyResult {
  status: string;
  response: string;
  error: string;
  /** Названия действий, которые программа отклонила без вопроса. */
  denied: string[];
  /** Ответ по схеме (--json-schema): объект, как его вернула программа; без схемы поля нет. */
  structured: unknown;
  /** Токены вызова, как их назвала программа. Чего в итоге нет, того нет и здесь: нулём не подменяется. */
  usage: AgyUsage | null;
}

/** Только числа: текста вопроса и ответа в замере нет. */
export interface AgyUsage {
  input?: number;
  output?: number;
  thinking?: number;
  cacheRead?: number;
  total?: number;
}

const USAGE_FIELDS: [keyof AgyUsage, string][] = [["input", "input_tokens"], ["output", "output_tokens"], ["thinking", "thinking_tokens"], ["cacheRead", "cache_read_tokens"], ["total", "total_tokens"]];

function usageOf(v: unknown): AgyUsage | null {
  if (!v || typeof v !== "object") return null;
  const out: AgyUsage = {};
  for (const [key, from] of USAGE_FIELDS) {
    const n = (v as Record<string, unknown>)[from];
    if (typeof n === "number" && Number.isFinite(n) && n >= 0) out[key] = Math.round(n);
  }
  return Object.keys(out).length ? out : null;
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

function events(stdout: string, marker: string): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.includes(marker)) continue;
    try {
      const o = JSON.parse(line) as unknown;
      if (o && typeof o === "object") out.push(o as Record<string, unknown>);
    } catch {
      // не JSON — не наша строка
    }
  }
  return out;
}

/** Последнее событие result в потоке. Незнакомые и битые строки пропускаются: формат потока меняется от версии к версии. */
export function lastResult(stdout: string): AgyResult | null {
  const found = events(stdout, '"result"').filter((o) => o.event === "result" && o.result && typeof o.result === "object").at(-1)?.result as Record<string, unknown> | undefined;
  if (!found) return null;
  const denied = Array.isArray(found.denied_actions) ? found.denied_actions.map((d: { display_name?: unknown; action?: unknown } | null) => str(d?.display_name) || str(d?.action)).filter(Boolean) : [];
  return { status: str(found.status), response: str(found.response), error: str(found.error), denied, structured: found.structured_output, usage: usageOf(found.usage) };
}

/**
 * Шаги с инструментом, которые программа довела до конца, по порядку и с повторами: шаг с состоянием DONE и без
 * ошибки. Отклонённый вызов (состояние ERROR) сюда не попадает. Число шагов — замер: во что обходится чтение проекта.
 */
export function doneSteps(stdout: string): string[] {
  const out: string[] = [];
  for (const o of events(stdout, '"tool_info"')) {
    const step = o.step_update as { step_type?: unknown; state?: unknown; tool_name?: unknown; tool_info?: { name?: unknown; error?: unknown } } | undefined;
    if (step?.step_type !== "tool" || step.state !== "DONE" || step.tool_info?.error) continue;
    out.push(str(step.tool_name) || str(step.tool_info?.name) || "(без имени)");
  }
  return out;
}

/** Инструменты, выполненные до конца, без повторов. По этому списку видно, не сделала ли модель чего-то сверх чтения. */
export function doneTools(stdout: string): string[] {
  return [...new Set(doneSteps(stdout))];
}

/** Идентификатор разговора этого вызова: из итога, а если до итога не дошло (таймаут) — из первого события. */
export function conversationOf(stdout: string): string {
  for (const o of events(stdout, '"conversation_id"').reverse()) {
    const id = str((o.result as { conversation_id?: unknown } | undefined)?.conversation_id) || str(o.conversation_id);
    if (id) return id;
  }
  return "";
}

/** Пути, которые модель пыталась прочитать и получила отказ: по ним видно, на чём оборвался ответ. */
export function refusedPaths(stdout: string): string[] {
  const out: string[] = [];
  for (const o of events(stdout, '"tool_info"')) {
    const info = (o.step_update as { tool_info?: { parameters?: Record<string, unknown>; error?: unknown } } | undefined)?.tool_info;
    const p = str(info?.parameters?.Path) || str(info?.parameters?.path);
    if (info?.error && p && !out.includes(p)) out.push(p);
  }
  return out;
}
