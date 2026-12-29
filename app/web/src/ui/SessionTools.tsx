import { useState } from "react";
import { post } from "../lib/control.ts";
import type { RunView } from "../lib/types.ts";
import type { contextRows, mcpRows } from "../../../core/session-tools.ts";
import type { Asked } from "../../../core/run-dial.ts";
import { num } from "../lib/format.ts";
import "./session-tools.css";

const states = { connected: "Работает", pending: "Подключается", failed: "Сбой", disabled: "Выключен", "needs-auth": "Нужен вход", unknown: "Состояние неизвестно" };

async function read<T>(url: string, body?: unknown) {
  const reply = body ? await post<Asked<T>>(url, body) : await fetch(url, { headers: { "x-jarvis": "1" } }).then(async r => {
    const data = await r.json();
    if (!r.ok) throw new Error(data.error ?? "Не удалось получить ответ");
    return data as Asked<T>;
  });
  if ("no" in reply) throw new Error(reply.no + (body && reply.late ? ". Не повторяй запрос, проверь результат позже." : ""));
  return reply.ok;
}

export function SessionTools({ run, section = "context" }: { run: RunView; section?: "context" | "lead" | "servers" }) {
  const [rows, setRows] = useState<ReturnType<typeof contextRows>>();
  const [servers, setServers] = useState<ReturnType<typeof mcpRows>>();
  const [hint, setHint] = useState("");
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const url = `/api/runs/${run.id}/live/`;
  const can = run.can ?? [];
  const ask = async (label: string, action: () => Promise<void>) => {
    if (busy) return;
    setBusy(label);
    setError("");
    setNotice("");
    try { await action(); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(""); }
  };
  const refresh = async () => setServers(await read<ReturnType<typeof mcpRows>>(url + "mcp"));
  const breakdown = async () => setRows(await read<ReturnType<typeof contextRows>>(url + "context"));
  const compact = async () => {
    await read(url + "compact", { hint });
    setHint("");
    setRows(undefined);
    setNotice("Разговор сжат. Размер уточнится после ответа модели.");
  };
  const reconnect = async (name: string) => {
    const sent = await read<boolean>(url + "reconnect", { name });
    await refresh();
    if (!sent) setNotice("Состояние сервера изменилось. Список обновлён.");
  };
  const asleep = !run.long && run.asleep && <span>Программа спит. Напиши ей, чтобы продолжить.</span>;
  const disabled = !!busy || !!run.asleep;
  const feedback = <><span role="status">{busy || notice}</span>{error && <span role="alert">{error}</span>}</>;
  if (section === "servers") return can.includes("mcpServerStatus") ? <details className="card session-details">
    <summary>Серверы инструментов</summary>
    <div className="session-tools">
      {run.long && run.asleep ? <span>Между ходами нет подключения к программе.</span> : asleep}
      <button className="btn btn-ghost btn-sm" disabled={disabled} onClick={() => void ask("Проверяю…", refresh)}>
        {servers ? "Обновить" : "Проверить"}
      </button>
      {servers?.length === 0 && <span>Не назначены</span>}
      {servers?.map(s => <div key={s.name}>
        <strong>{s.name}</strong> · {states[s.status]}
        {s.why && <p>{s.why}</p>}
        {can.includes("reconnectMcpServer") && (s.status === "failed" || s.status === "needs-auth") &&
          <button className="btn btn-ghost btn-sm" disabled={disabled} onClick={() => void ask("Подключаю…", () => reconnect(s.name))}>Подключить заново</button>}
      </div>)}
      {feedback}
    </div>
  </details> : null;
  if (section === "lead" && (!can.includes("compact") || run.asleep)) return null;
  return <div className="session-tools">
    {asleep}
    {section === "context" && (can.includes("getContextUsage") ? <>
      <button className="btn btn-ghost btn-sm" disabled={disabled} onClick={() => void ask("Измеряю контекст…", breakdown)}>
        {rows ? "Обновить разбивку" : "Чем занят контекст"}
      </button>
      {rows && (rows.length ? <dl>{rows.map(r => <div key={r.label}><dt>{r.label}</dt><dd className="num">{num(r.tokens)}</dd></div>)}</dl> : <span>Пока нет замера</span>)}
    </> : <span>Программа не даёт разбивки контекста.</span>)}
    {can.includes("compact") && (run.long ? <span>В Persistent ручное сжатие недоступно. Ходами управляет Jarvis.</span> : <details>
      <summary>Сжать разговор</summary>
      <p>Останется краткая сводка. Часть деталей может потеряться. Сжатие расходует лимит.</p>
      {can.includes("compactHint") && <input aria-label="Что сохранить" placeholder="Что сохранить (необязательно)" value={hint} maxLength={2000} onChange={e => setHint(e.target.value)} />}
      {run.model.startsWith("codex/") && <span>Codex указание не принимает</span>}
      <button className="btn btn-sm" disabled={disabled || run.status !== "idle" || !run.sessionId} onClick={() => void ask("Сжимаю…", compact)}>Сжать</button>
      {(run.status !== "idle" || !run.sessionId) && !disabled && <span> Дождись ответа программы.</span>}
    </details>)}
    {feedback}
  </div>;
}
