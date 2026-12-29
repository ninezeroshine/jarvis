// Карточка «Задача» на странице запуска: итог и время — сразу, учёт ходов и расхода — под «Подробности».
import { useState } from "react";
import { labels } from "../../../core/work-types.ts";
import type { RunView } from "../lib/types.ts";
import { duration, plural, tok } from "../lib/format.ts";
import { FileDiff } from "lucide-react";
import { acceptResult } from "../lib/control.ts";
import { useChangesCount, useRemarks } from "../lib/changes.ts";
import { said } from "../lib/remark-text.ts";
import { href } from "../lib/router.ts";

/** Вход в разбор изменений. Ничего не изменено и замечаний нет — ссылки нет. alone — своей карточкой, когда учёта задачи нет. */
function ChangesLink({ run, alone }: { run: RunView; alone?: boolean }) {
  const files = useChangesCount(run.id, `${run.status}|${run.updatedAt}`);
  const remarks = useRemarks(run.id).filter(said).length;
  if (!files && !remarks) return null;
  const link = (
    <a className="btn" href={href.changes(run.id)}>
      <FileDiff /> Изменения{files ? ` · ${files} ${plural(files, ["файл", "файла", "файлов"])}` : ""}
      {remarks > 0 && <span className="amber">{remarks} не отправлено</span>}
    </a>
  );
  return alone ? <section className="card">{link}</section> : <div className="work-changes">{link}</div>;
}

export function WorkSummary({ run, children }: { run: RunView; children?: React.ReactNode }) {
  const [busy, setBusy] = useState(false);
  const stats = run.taskStats ?? run.workStats;
  const result = run.outcome;
  if (run.kind !== "worker") return null;
  if (!stats) return children ? <section className="card work-summary"><ChangesLink run={run} />{children}</section> : <ChangesLink run={run} alone />;
  const usage = stats.tokens;
  const hint = run.workStats?.repeatHint;
  const count = (n: number | null | undefined) => n == null ? "—" : tok(n);
  const idle = run.status === "idle" && !run.survey;
  // Версия задачи растёт, когда владелец или ведущий меняет требования: человеку важно, что проверка была до правки
  const version = run.requirementVersion ?? 1;
  return (
    <section className="card work-summary" aria-label="Результат и расход задачи">
      <div className="card-title">
        Задача
        {version > 1 && <span className="card-meta">менялась {version - 1} {plural(version - 1, ["раз", "раза", "раз"])}</span>}
      </div>
      {result && idle && (
        <div className="work-verdict">
          <strong className={result.state === "failed" ? "coral" : result.state === "manual" || result.state === "verified" ? "" : "amber"}>
            {labels[result.state]}
          </strong>
          <div className="faint">{result.reason}</div>
          {result.accepted && <time>{new Date(result.accepted).toLocaleString("ru-RU")}</time>}
          {result.evidence.map(e => <a href={`#/r/${run.id}?at=${encodeURIComponent(e.tool)}`} className="link" key={e.tool}>{e.ok ? "✓" : "×"} {e.command}{e.version < version ? " · до последней правки задачи" : ""}</a>)}
          {result.state === "unchecked" && (
            <button type="button" className="btn btn-sm" disabled={busy} onClick={async () => {
              if (!window.confirm("Ты проверил этот результат и принимаешь его?")) return;
              setBusy(true);
              try { await acceptResult(run.id, result.id); } finally { setBusy(false); }
            }}>Принять вручную</button>
          )}
        </div>
      )}
      <ChangesLink run={run} />
      {children}
      {hint && <p className="amber">Действия повторялись без новых результатов. {hint.step &&
        <a className="link" href={`#/r/${run.id}?at=${encodeURIComponent(hint.step)}`}>Последний успешный шаг</a>} Проверь, что изменилось, или смени подход.</p>}
      <details className="work-more">
        <summary>Работал {duration(stats.activeMs)} · ждал {duration(stats.waitMs)}</summary>
        <dl className="mini-stats">
          <div><dt>запусков</dt><dd>{stats.runs}</dd></div>
          <div><dt>ходов модели</dt><dd>{stats.turns}</dd></div>
          <div><dt>шагов</dt><dd>{stats.steps}</dd></div>
          <div><dt>уточнений по ходу</dt><dd>{stats.interventions}</dd></div>
          <div><dt>продолжений и повторов</dt><dd>{stats.retries}</dd></div>
          {!!stats.repeats && <div><dt>ходов по кругу</dt><dd>{stats.repeats}</dd></div>}
          {!!stats.subagentSteps && <div><dt>ответов субагентов</dt><dd>{stats.subagentSteps}</dd></div>}
          <div><dt>прочитано токенов</dt><dd>{count(usage?.input)}</dd></div>
          {usage?.cached != null && <div><dt>из них из кэша</dt><dd>{count(usage.cached)}</dd></div>}
          <div><dt>написано токенов</dt><dd>{count(usage?.output)}</dd></div>
          {usage?.reasoning != null && <div><dt>из них на мысли</dt><dd>{count(usage.reasoning)}</dd></div>}
        </dl>
        <p className="faint">Сумма по всем запускам этой задачи. {usage ? stats.incomplete ? "Часть расхода неизвестна." : "Токены — по счётчикам программы." : "Расход пока неизвестен."} <a className="link" href="#/monitor">Лимиты подписок</a></p>
      </details>
    </section>
  );
}
