import { useState } from "react";
import { labels } from "../../../core/work-types.ts";
import type { RunView } from "../lib/types.ts";
import { duration, tok } from "../lib/format.ts";
import { acceptResult } from "../lib/control.ts";

export function WorkSummary({ run }: { run: RunView }) {
  const [busy, setBusy] = useState(false);
  const stats = run.taskStats ?? run.workStats;
  const result = run.outcome;
  if (!stats || run.kind !== "worker") return null;
  const usage = stats.tokens;
  const hint = run.workStats?.repeatHint;
  const count = (n: number | null | undefined) => n == null ? "—" : tok(n);
  const idle = run.status === "idle" && !run.survey;
  return (
    <section className="card work-summary" aria-label="Результат и расход задачи">
      <div className="card-title">Задача · версия {run.requirementVersion ?? 1}</div>
      {result && idle && (
        <div className="work-verdict">
          <strong className={result.state === "failed" ? "coral" : result.state === "manual" || result.state === "verified" ? "" : "amber"}>
            {labels[result.state]}
          </strong>
          <div className="faint">{result.reason}</div>
          {result.accepted && <time>{new Date(result.accepted).toLocaleString("ru-RU")}</time>}
          {result.evidence.map(e => <a href={`#/r/${run.id}?at=${encodeURIComponent(e.tool)}`} className="link" key={e.tool}>{e.ok ? "✓" : "×"} {e.command} · v{e.version}</a>)}
          {result.state === "unchecked" && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={async () => {
              if (!window.confirm("Ты проверил этот результат и принимаешь текущую версию?")) return;
              setBusy(true);
              try { await acceptResult(run.id, result.id); } finally { setBusy(false); }
            }}>Принять вручную</button>
          )}
        </div>
      )}
      <dl className="mini-stats">
        <div><dt>запусков · ходов</dt><dd>{stats.runs} · {stats.turns}</dd></div>
        <div><dt>в работе</dt><dd>{duration(stats.activeMs)}</dd></div>
        <div><dt>ожидание</dt><dd>{duration(stats.waitMs)}</dd></div>
        <div><dt>шаги · повторы</dt><dd>{stats.steps} · {stats.retries}</dd></div>
        <div><dt>уточнения</dt><dd>{stats.interventions}</dd></div>
        {!!stats.repeats && <div><dt>ходов с повторами действий</dt><dd>{stats.repeats}</dd></div>}
        <div><dt>вход · выход</dt><dd>{count(usage?.input)} · {count(usage?.output)}</dd></div>
        {usage?.cached != null && <div><dt>из входа в кэше</dt><dd>{count(usage.cached)}</dd></div>}
        {usage?.reasoning != null && <div><dt>из выхода на рассуждения</dt><dd>{count(usage.reasoning)}</dd></div>}
        {!!stats.subagentSteps && <div><dt>ответы субагентов</dt><dd>{stats.subagentSteps}</dd></div>}
      </dl>
      <p className="faint">Время суммируется по запускам. В повторы входят автопродолжения. {usage ? stats.incomplete ? "Часть расхода неизвестна." : "По счётчикам движка." : "Расход пока неизвестен."} <a className="link" href="#/monitor">Лимиты аккаунта</a></p>
      {hint && <p className="amber">Действия повторялись без новых результатов. {hint.step &&
        <a className="link" href={`#/r/${run.id}?at=${encodeURIComponent(hint.step)}`}>Последний успешный шаг</a>} Проверь, что изменилось, или смени подход.</p>}
    </section>
  );
}
