// Страница запуска из панели: живая лента агента, решения, сообщения вдогонку, режим и остановка.
import { ChevronRight, CircleStop, Loader2, Pause, Sparkles } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { Mode, RunItem, RunView } from "../lib/types.ts";
import { WorkSummary } from "../ui/WorkSummary.tsx";
import { BROWSER_NOTE, effortLabel, ensureThread, handoverRun, interruptRun, loadThread, queuedWords, revokeGrant, runModelLabel, sendRun, setRunMode, statusLabel, stopRun, useModeOptions, useModels, useThread, useUi } from "../lib/control.ts";
import { useReplyTarget } from "../ui/ContextMenu.tsx";
import { ATTACH_HINT, Composer, type ComposerHandle } from "../ui/Composer.tsx";
import { ctxWindowOf } from "../lib/derive.ts";
import { ago, dayMonth, hhmm, tok } from "../lib/format.ts";
import { go, href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { ContextField } from "../ui/meters.tsx";
import { HoldBar, RunThread } from "../ui/RunThread.tsx";
import { SoftStopChip } from "../ui/cards.tsx";
import { LoadError, Reveal, SwapText, useNow } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";
import { ACCESS } from "../../../core/access.ts";

/** Серверы MCP, которые подошли запуску, но не даны: имя и причина словами ядра (pickMcp в core/mcp.ts). */
function RefusedMcp({ mcp }: { mcp?: string[] }) {
  const refused = (mcp ?? []).flatMap((x) => {
    const m = /^(.*?) \(не дан: (.*)\)$/.exec(x);
    return m ? [{ name: m[1]!, why: m[2]! }] : [];
  });
  if (!refused.length) return null;
  // Одна причина на всех (программа не принимает MCP владельца) видна сразу, разные — подсказкой
  const [first] = refused;
  const same = refused.every((x) => x.why === first!.why);
  return (
    <span className="chip" style={{ maxWidth: "100%" }} data-tip={same ? undefined : refused.map((x) => `${x.name}: ${x.why}`).join(" · ")}>
      <span className="clip">MCP не дан: {refused.map((x) => x.name).join(", ")}{same ? ` — ${first!.why}` : ""}</span>
    </span>
  );
}

/** at — шаг из ссылки (#/r/<id>?at=<шаг>): лента прокручивает к нему; шага в журнале нет — сообщение со ссылкой на историю. */
export function RunPage({ id, at }: { id: string; at?: string }) {
  const hasSnap = useStore((s) => !!s.snap);
  const run = useStore((s) => s.snap?.runs.find((r) => r.id === id) ?? null);
  const project = useStore((s) => (run?.projectId ? s.snap?.projects.find((p) => p.id === run.projectId) : undefined));
  const window = useStore((s) => ctxWindowOf(s.snap?.runs.find((r) => r.id === id), s.snap));
  const leads = useStore((s) => s.snap?.leads);
  const [handing, setHanding] = useState(false);
  const thread = useThread(id);
  const now = useNow(5000);
  const [empty, setEmpty] = useState(true);
  const composer = useRef<ComposerHandle>(null);

  useEffect(() => ensureThread(id), [id]);
  // Это прошлый разговор ведущего: его текущий разговор — другой (пересменка). Значение — id текущего.
  const leadCur = run?.kind === "jarvis" ? leads?.find((l) => l.id === run.lead)?.runId : undefined;
  const moved = leadCur && leadCur !== id ? leadCur : null;
  // Реплика в разговор ведущего после паузы ушла в новый разговор (автопересменка) — страница переходит за ней
  const send = async (text: string, attachments: string[] = []) => {
    // Прошлый разговор ведущего (после пересменки): реплика здесь разбудит его целиком — переспросить до дорогого хода
    if (moved && !globalThis.confirm(`Разговор продолжен в новом (#/r/${moved}). Ответ здесь разбудит этот разговор: дорогой ход, около ${Math.round((run?.ctx ?? 0) / 1000)} тыс. токенов запишутся заново. Отправить сюда?`)) return null;
    const r = await sendRun(id, text, attachments);
    if (r?.runId) go(`#/r/${r.runId}`);
    return r;
  };
  useReplyTarget(id, {
    put: (t) => composer.current?.append(t),
    // «Объясни проще» с плашки выделения — тот же путь, что поле ниже; отказ ядра — текст дописывается в поле
    send: async (t) => {
      if ((await send(t)) === null) composer.current?.append(t);
    },
  });
  // «Написать исполнителю» из меню: курсор в поле этого запуска
  const focusRun = useUi((s) => s.focusRun);
  const models = useModels();
  const modes = useModeOptions(run?.model ?? "");
  useEffect(() => {
    if (focusRun?.id === id) requestAnimationFrame(() => composer.current?.focus());
  }, [focusRun, id, !!run]); // eslint-disable-line react-hooks/exhaustive-deps

  // Снимка ядра ещё нет — это загрузка: сказать «не найден» можно, только сверившись с ним
  if (!run && !hasSnap)
    return (
      <div className="page">
        <SnapshotWait className="card" title="Запуск не открылся">
          <div className="skel" style={{ height: 34, width: "50%", marginBottom: 20 }} />
          <div className="card skel" style={{ height: 360 }} />
        </SnapshotWait>
      </div>
    );
  if (!run)
    return (
      <div className="page">
        <div className="card empty">
          <b>Запуск не найден</b>
          Возможно, ядро перезапускалось. История сессии осталась в разделе «Сессии».
        </div>
      </div>
    );

  const active = run.status === "working" || run.status === "waiting";
  // Ждёт владельца: карточка решения или открытый лист опроса (лист ход не держит, запуск при этом стоит)
  const owner = run.status === "waiting" || (!!run.survey && run.status !== "working" && run.status !== "queued");
  // Исполнитель закрытого помощника: ядро откажет в сообщении и ответе на лист, пока владелец не передаст его Джарвису
  const orphan = run.kind === "worker" && !!leads && !leads.some((l) => l.id === run.lead);
  // Разговор закрытого помощника: ядро на сообщение ответит «не найден или закрыт», поэтому писать сюда не зовём
  const closedTalk = run.kind === "jarvis" && !!leads && !leads.some((l) => l.id === run.lead);

  return (
    <div className="page run-page">
      <Reveal className="page-head">
        <div style={{ minWidth: 0, flex: "1 1 300px" }}>
          <div className="crumbs">
            <a href={href.sessions()}>Сессии</a>
            <ChevronRight size={13} />
            {project ? <a href={href.project(project.id)}>{project.name}</a> : <span>запуск из панели</span>}
          </div>
          <h1 className="page-title session-title">{run.title}</h1>
          <div className="chips-row">
            <span className={`chip ${owner ? "chip-amber" : active ? "chip-lime" : run.status === "error" ? "chip-coral" : ""}`}>
              <span className={`dot ${owner ? "dot-amber" : active ? "dot-lime is-live" : run.status === "error" ? "dot-coral" : ""}`} style={{ width: 6, height: 6 }} />
              <SwapText text={statusLabel(run)} />
            </span>
            <span className="chip" data-tip={effortLabel(run, models) ? `Модель и уровень мышления этого запуска` : undefined}>
              {runModelLabel(run, models)}
            </span>
            {run.access && run.access !== "normal" && (
              <span className={`chip ${run.access === "turbo" ? "chip-amber" : ""}`} data-tip={ACCESS[run.access].tip}>
                {ACCESS[run.access].label}
              </span>
            )}
            {run.kind === "worker" && run.browser && (
              <span className="chip chip-amber" data-tip={`${BROWSER_NOTE} Действия видны в ленте строками «браузер». Работает, пока включён «Браузер у агентов» в настройках.`}>
                с браузером
              </span>
            )}
            <RefusedMcp mcp={run.mcp} />
            <SoftStopChip run={run} />
            <span className="chip">начат {dayMonth(run.createdAt)}, {hhmm(run.createdAt)}</span>
            {run.sessionId && (
              <a className="chip chip-ghost link" href={href.session(run.sessionId)} data-tip="Весь разговор этого запуска — в истории сессий">
                в истории
              </a>
            )}
          </div>
        </div>
        <div className="run-controls">
          {active && (
            <button className="btn" onClick={() => void interruptRun(run.id)} data-tip-below data-tip-end data-tip="Прервать текущий ход; сессия останется, можно написать дальше">
              <Pause /> Прервать
            </button>
          )}
          {run.status !== "stopped" && (
            <button className="btn btn-ghost" onClick={() => void stopRun(run.id)} data-tip-below data-tip-end data-tip="Завершить процесс агента">
              <CircleStop /> Остановить
            </button>
          )}
        </div>
      </Reveal>

      <div className="run-layout">
        <Reveal i={1} className="run-main">
          <section className="card run-thread" data-scroll>
            {at && thread?.loaded && !thread.items.some((x) => x.k === "tool" && x.id === at) && (
              <div className="th-note tone-amber run-miss" role="status">
                Шага из ссылки нет в журнале запуска: журнал хранит последние 600 событий, этот шаг старше.
                {run.sessionId ? (
                  <>
                    {" "}
                    Весь разговор — <a href={href.session(run.sessionId)}>в истории сессии</a>.
                  </>
                ) : null}
              </div>
            )}
            {thread && thread.items.length > 0 ? (
              <RunThread runId={run.id} items={thread.items} working={run.status === "working"} doing={run.doing} onReuse={(t) => composer.current?.setText(t)} focusStep={at} />
            ) : thread?.error ? (
              <LoadError title="Лента не загрузилась" error={thread.error} onRetry={() => void loadThread(id)} />
            ) : thread?.loaded ? (
              <div className="empty">
                <b>Событий пока нет</b>
                Лента появится, когда агент начнёт работу.
              </div>
            ) : (
              <div className="skel" style={{ height: 160 }} />
            )}
          </section>
          <div className="run-composer">
            {run.status === "queued" && (run.blockedBy || run.memWait || run.guardWait) && <HoldBar runId={run.id} held={run.blockedBy} mem={run.queuedWhy} guard={run.guardWait} />}
            {run.status === "waiting" && run.blockedBy && <HoldBar runId={run.id} held={run.blockedBy} plan />}
            {orphan && (
              <div className="run-orphan" role="status">
                <span>Помощник, который вёл этот запуск, закрыт: исполнителю некому отчитываться, сообщения и ответы ему не уйдут. Передай его Джарвису — дальше его отчёты пойдут Джарвису.</span>
                <button
                  className="btn btn-sm"
                  disabled={handing}
                  onClick={async () => {
                    setHanding(true);
                    await handoverRun(run.id);
                    setHanding(false);
                  }}
                >
                  {handing && <Loader2 className="spin" />} Передать Джарвису
                </button>
              </div>
            )}
            {closedTalk && (
              <div className="run-orphan" role="status">
                <span>Помощник, который вёл этот разговор, закрыт: разговор остался для чтения, писать в него нельзя. Новую задачу дай Джарвису или новому помощнику.</span>
              </div>
            )}
            {run.suggestion && empty && !active && (
              <button className="drawer-suggest" onClick={() => composer.current?.setText(run.suggestion!)}>
                <Sparkles size={13} /> <span className="clip">{run.suggestion}</span>
              </button>
            )}
            <Composer
              ref={composer}
              draftKey={`run:${run.id}`}
              dropZone=".run-main"
              canSubmit={!closedTalk}
              placeholder={
                closedTalk
                  ? "Помощник закрыт — разговор только для чтения"
                  : moved
                  ? `Разговор продолжен в новом (#/r/${moved}) — ответ здесь разбудит этот, дорогой ход`
                  : run.survey && !active && run.status !== "queued"
                  ? "Агент ждёт твоих ответов на опрос выше — сообщение здесь продолжит его без ответов"
                  : run.status === "stopped"
                  ? "Сессия остановлена — сообщение поднимет её снова с той же историей"
                  : run.status === "queued"
                    ? `Запуск ${queuedWords(run)} — сообщение уйдёт агенту вместе с задачей`
                    : active
                      ? "Сообщение уйдёт агенту следующим"
                      : "Написать агенту…"
              }
              hint={`${ATTACH_HINT} · картинку, PDF и небольшой текст агент увидит сразу, остальное ляжет в папку проекта`}
              onSubmit={async (m) => (await send(m.text, m.attachments)) !== null}
              onState={(s) => setEmpty(s.empty)}
            />
          </div>
        </Reveal>
        <Reveal i={2} className="run-side">
          <WorkSummary run={run} />
          <GrantLog runId={run.id} grants={run.grants ?? []} items={thread?.items ?? []} />
          <AutoLog items={thread?.items ?? []} />
          <section className="card">
            <div className="card-title" style={{ marginBottom: 14 }}>Контекст</div>
            <ContextField tokens={run.ctx} window={window} />
            <dl className="mini-stats" style={{ marginTop: 18 }}>
              <div><dt>вывод</dt><dd className="num">{tok(run.output)}</dd></div>
              <div><dt>активность</dt><dd>{ago(run.updatedAt, now)}</dd></div>
            </dl>
          </section>
          <section className="card">
            <div className="card-title" style={{ marginBottom: 12 }}>Режим</div>
            <div className="mode-list">
              {/* «Сначала план» — только у программы с режимом плана (plan в списке моделей); сервер отказывает так же */}
              {modes.filter((m) => m.value !== "plan" || run.mode === "plan" || models.find((x) => x.value === run.model)?.plan !== false).map((m) => (
                <button key={m.value} className={`mode-opt ${run.mode === m.value ? "is-on" : ""}`} onClick={() => void setRunMode(run.id, m.value as Mode)}>
                  <span className="mode-dot" />
                  <span>
                    <b>{m.label}</b>
                    <span className="faint">{m.hint}</span>
                  </span>
                </button>
              ))}
            </div>
          </section>
        </Reveal>
      </div>
    </div>
  );
}

/**
 * Разрешения владельца «до конца запуска» и команды, которые по ним прошли без карточки. Действующее разрешение —
 * янтарная точка (решение человека) и «Отозвать»; команды остаются в журнале и после того, как разрешение снято.
 */
function GrantLog({ runId, grants, items }: { runId: string; grants: NonNullable<RunView["grants"]>; items: RunItem[] }) {
  const log = items.filter((x): x is Extract<RunItem, { k: "auto" }> => x.k === "auto" && !!x.grant);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  if (!grants.length && !log.length) return null;
  const shown = open ? log.slice().reverse() : log.slice(-3).reverse();
  const revoke = async (tool: string) => {
    setBusy(tool);
    await revokeGrant(runId, tool);
    setBusy(null);
  };
  return (
    <section className="card auto-log">
      <div className="card-title" style={{ marginBottom: 10 }} data-tip-below data-tip="Деплой, загрузки файлов на сайт, действия на серверах и чтение вне проекта, которые ты разрешил до конца запуска: идут без карточки, пока агент не закончит ход">
        Разрешено на запуск{log.length ? ` · ${log.length}` : ""}
      </div>
      {grants.length > 0 ? (
        <ul className="grant-list">
          {grants.map((g) => (
            <li key={g.tool}>
              <span className="dot dot-amber" style={{ width: 6, height: 6 }} />
              <span className="grant-what">
                <code className="clip">{g.tool}</code>
                <span className="faint clip">{g.rule}</span>
              </span>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy === g.tool} onClick={() => void revoke(g.tool)}>
                {busy === g.tool && <Loader2 className="spin" />} Отозвать
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="grant-off faint">Разрешение снято — следующее такое действие придёт карточкой.</p>
      )}
      {log.length > 0 ? (
        <ul className="auto-log-list">
          {shown.map((x) => (
            <li key={x.id} data-tip={`разрешено на запуск · ${x.command}`}>
              <span className="faint num">{hhmm(x.t)}</span>
              <code>{x.command}</code>
            </li>
          ))}
        </ul>
      ) : (
        <p className="grant-off faint">Пока ни одна команда по разрешению не прошла.</p>
      )}
      {log.length > 3 && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(!open)}>
          {open ? "Свернуть" : `Показать все ${log.length}`}
        </button>
      )}
    </section>
  );
}

/** Журнал команд, которые ядро одобрило само (белый список безопасных). Пусто — блока нет. */
function AutoLog({ items }: { items: RunItem[] }) {
  const log = items.filter((x): x is Extract<RunItem, { k: "auto" }> => x.k === "auto" && !x.grant);
  const [open, setOpen] = useState(false);
  if (!log.length) return null;
  const shown = open ? log.slice().reverse() : log.slice(-3).reverse();
  return (
    <section className="card auto-log">
      <div className="card-title" style={{ marginBottom: 10 }} data-tip-below data-tip="Одобренное без клика: безопасные команды (чтение, git status/add/commit, npm run check и подобные) и то, что пропустил уровень допуска Авто или Турбо">
        Автоодобрено · {log.length}
      </div>
      <ul className="auto-log-list">
        {shown.map((x) => (
          <li key={x.id} data-tip={x.by ? `${x.label} · ${x.command}` : x.command}>
            <span className="faint num">{hhmm(x.t)}</span>
            <code>{x.command}</code>
          </li>
        ))}
      </ul>
      {log.length > 3 && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => setOpen(!open)}>
          {open ? "Свернуть" : `Показать все ${log.length}`}
        </button>
      )}
    </section>
  );
}
