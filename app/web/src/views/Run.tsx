// Страница запуска из панели: живая лента агента, решения, сообщения вдогонку, режим и остановка.
import { ChevronRight, CircleStop, Loader2, Pause, Sparkles } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Mode, RunItem, RunView } from "../lib/types.ts";
import { WorkSummary } from "../ui/WorkSummary.tsx";
import { BROWSER_NOTE, effortLabel, ensureThread, handoverRun, interruptRun, loadThread, queuedWords, runModelLabel, sendRun, setRunEffort, setRunMode, statusLabel, stopRun, useModeOptions, useModels, useThread, useUi } from "../lib/control.ts";
import { revokeGrant } from "../lib/decisions.ts";
import { useReplyTarget } from "../ui/ContextMenu.tsx";
import { ATTACH_HINT, Composer, type ComposerHandle } from "../ui/Composer.tsx";
import { dayMonth, hhmm } from "../lib/format.ts";
import { PHONE } from "../lib/phone.ts";
import { bootedHere } from "../lib/place.ts";
import { go, href, sideOf } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { CrossReview } from "./CrossReview.tsx";
import { ContextCard, RefusedMcp } from "../ui/RunHealth.tsx";
import { ReturnTalk } from "../ui/ReturnTalk.tsx";
import { HoldBar, RunThread } from "../ui/RunThread.tsx";
import { ModeMenu } from "../ui/ModeMenu.tsx";
import { LongJob } from "../ui/LongJob.tsx";
import { useScrollMemory } from "../ui/LeadTools.tsx";
import { TurnChips } from "../ui/TurnChips.tsx";
import { UltraChip, WordChip, useRunSwitches } from "../ui/UltraCode.tsx";
import { sendTurn, useTurn } from "../lib/turn.ts";
import { SoftStopChip } from "../ui/cards.tsx";
import { LoadError, Reveal, SwapText, useMedia } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";
import { ACCESS } from "../../../core/access.ts";
import { placeOfRun } from "../../../core/mode-rights.ts";
import { ProjectCommands } from "../ui/ProjectCommands.tsx";
import { usePast } from "./ResumeSession.tsx";

const samePlace = (a: string, b: string) => [a, b].map((p) => p.replace(/\//g, "\\").replace(/\\+$/, "").toLowerCase()).every((p, _, l) => p === l[0]);

/**
 * at — шаг из ссылки (#/r/<id>?at=<шаг>): лента прокручивает к нему; шага в журнале нет — сообщение со ссылкой на историю.
 * side — телефон: вместо ленты на экране шапка запуска, итог и настройки («Детали»).
 */
export function RunPage({ id, at, side }: { id: string; at?: string; side?: boolean }) {
  const hasSnap = useStore((s) => !!s.snap);
  const run = useStore((s) => s.snap?.runs.find((r) => r.id === id) ?? null);
  const project = useStore((s) => (run?.projectId ? s.snap?.projects.find((p) => p.id === run.projectId) : undefined));
  const leads = useStore((s) => s.snap?.leads);
  const [handing, setHanding] = useState(false);
  const thread = useThread(id);
  const [empty, setEmpty] = useState(true);
  const [typed, setTyped] = useState("");
  const composer = useRef<ComposerHandle>(null);

  const box = useRef<HTMLElement>(null);
  // Запуск открывают посмотреть последнее, поэтому место ленты возвращается, только если страницу перезагрузили на нём же
  useScrollMemory(`run:${id}`, box, !!run && !!thread?.loaded && thread.items.length > 0, () => !at && bootedHere());

  useEffect(() => ensureThread(id), [id]);
  // Продолженная сессия: прошлые реплики — в той же ленте, перед своими
  const past = usePast(run?.origin);
  const feed = useMemo(() => [...past.items, ...(thread?.items ?? [])], [past.items, thread?.items]);
  // Давно законченного запуска в списке ядра нет: запрос ленты поднимает его с диска, и он приходит событием
  const lifted = !run && hasSnap && !!thread?.loaded;
  useEffect(() => {
    if (lifted) void loadThread(id);
  }, [lifted, id]);
  // Это прошлый разговор ведущего: его текущий разговор — другой (пересменка). Значение — id текущего.
  const leadCur = run?.kind === "jarvis" ? leads?.find((l) => l.id === run.lead)?.runId : undefined;
  const moved = leadCur && leadCur !== id ? leadCur : null;
  const turn = useTurn(id, run?.model ?? "", run ? placeOfRun(run) : "work", run?.effort ?? "", run, () => composer.current?.focus(), typed);
  const switches = useRunSwitches(run);
  // Реплика в разговор ведущего после паузы ушла в новый разговор (автопересменка) — страница переходит за ней
  const send = async (text: string, attachments: string[] = [], sendId?: string) => {
    // Прошлый разговор ведущего (после пересменки): реплика здесь разбудит его целиком — переспросить до дорогого хода
    if (moved && !globalThis.confirm(`Разговор продолжен в новом (#/r/${moved}). Ответ здесь разбудит этот разговор: дорогой ход, около ${Math.round((run?.ctx ?? 0) / 1000)} тыс. токенов запишутся заново. Отправить сюда?`)) return null;
    const r = await sendTurn(id, turn, (t) => sendRun(id, text, attachments, t, sendId));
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
  const phone = useMedia(PHONE);
  const models = useModels();
  const modes = useModeOptions(run?.model ?? "");
  useEffect(() => {
    if (focusRun?.id === id) requestAnimationFrame(() => composer.current?.focus());
  }, [focusRun, id, !!run]); // eslint-disable-line react-hooks/exhaustive-deps

  // Нет снимка или ответа о ленте — это загрузка: сказать «не найден» можно, только сверившись с ядром
  if (!run && (!hasSnap || !thread?.error))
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
          Журнала этого запуска у ядра нет. Разговор мог остаться в разделе «Сессии».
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
    <div className={`page run-page ${side ? "is-side" : ""}`}>
      {/* Шапка запуска на телефоне — в «Деталях»; над лентой остаётся строка: чья она и что с ней */}
      {phone && !side && (
        <a className="run-strip" href={sideOf(href.run(run.id))} aria-label={`${run.title}, ${statusLabel(run)}. Подробности запуска`}>
          <span className={`dot ${owner ? "dot-amber" : active ? "dot-lime is-live" : run.status === "error" ? "dot-coral" : ""}`} />
          <b className="clip">{run.title}</b>
          <span className="faint clip">{statusLabel(run)}</span>
          <ChevronRight size={14} className="faint" />
        </a>
      )}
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
            {/* Разговор ведущего меняет мышление на своей вкладке, исполнитель закрытого помощника — после передачи Джарвису */}
            {run.kind === "worker" && !run.long && !orphan && effortLabel(run, models) ? (
              <ModeMenu
                model={run.model}
                place={placeOfRun(run)}
                value={run.effort ?? ""}
                applied={run.appliedEffort}
                turn={turn}
                switches={switches}
                onChange={(level) => void setRunEffort(run.id, level)}
                label={runModelLabel(run, models)}
                ariaLabel={`Мышление исполнителя: ${runModelLabel(run, models)}`}
                tip="Модель запуска; уровень мышления можно сменить"
                className="is-chip"
              />
            ) : (
              <span className="chip" data-tip={effortLabel(run, models) ? `Модель и уровень мышления этого запуска` : undefined}>
                {runModelLabel(run, models)}
              </span>
            )}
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
          {!run.long && active && (
            <button className="btn" onClick={() => void interruptRun(run.id)} data-tip-below data-tip-end data-tip="Прервать текущий ход; сессия останется, можно написать дальше">
              <Pause /> Прервать
            </button>
          )}
          {!run.long && run.status !== "stopped" && (
            <button className="btn btn-ghost" onClick={() => void stopRun(run.id)} data-tip-below data-tip-end data-tip="Завершить процесс агента">
              <CircleStop /> Остановить
            </button>
          )}
        </div>
      </Reveal>

      {run.long && <LongJob key={run.id} run={run} />}
      <div className="run-layout">
        <Reveal i={1} className="run-main">
          <section className="card run-thread" data-scroll ref={box}>
            {past.head}
            {at && thread?.loaded && !feed.some((x) => x.k === "tool" && x.id === at) && (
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
            {thread && feed.length > 0 && (thread.items.length > 0 || !thread.error) ? (
              <RunThread runId={run.id} items={feed}working={run.status === "working"} doing={run.doing} onReuse={(t) => composer.current?.setText(t)} focusStep={at} />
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
            {moved && run.lead && (
              <div className="th-handoff th-past run-return">
                <div className="th-handoff-foot">
                  <ReturnTalk lead={run.lead} from={run.id} ctx={run.ctx} label="Вернуть этот разговор" onDone={() => go(href.lead(run.lead!))} />
                </div>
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
            <UltraChip run={run} switches={switches} can={!orphan} />
            <WordChip word={turn.word} onToggle={() => turn.toggle("plain")} self={run.id} />
            <TurnChips turn={turn} />
            <Composer
              ref={composer}
              draftKey={`run:${run.id}`}
              history={thread?.items}
              onReturned={turn.restore}
              suggest={run.kind === "jarvis" ? undefined : `run=${run.id}`}
              dropZone=".run-main"
              canSubmit={!closedTalk && (!run.long || ["working", "survey", "sleep"].includes(run.long.phase))}
              working={run.status === "working"}
              onStop={() => void interruptRun(run.id)}
              placeholder={
                closedTalk
                  ? "Помощник закрыт — разговор только для чтения"
                  : run.long
                  ? run.long.phase === "working" ? "Поправить задачу на ходу…" : run.long.reason
                  : moved
                  ? `Разговор продолжен в новом (#/r/${moved}) — ответ здесь разбудит этот, дорогой ход`
                  : run.survey && !active && run.status !== "queued"
                  ? "Агент ждёт твоих ответов на опрос выше — сообщение здесь продолжит его без ответов"
                  : run.status === "stopped"
                  ? "Сессия остановлена — сообщение поднимет её снова с той же историей"
                  : run.status === "queued"
                    ? `Запуск ${queuedWords(run)} — сообщение уйдёт агенту вместе с задачей`
                    : active
                      ? phone ? "Уйдёт следующим…" : "Сообщение уйдёт агенту следующим"
                      : "Написать агенту…"
              }
              hint={`${ATTACH_HINT} · картинку, PDF и небольшой текст агент увидит сразу, остальное ляжет в папку проекта`}
              onSubmit={async (m) => (await send(m.text, m.attachments, m.sendId)) !== null}
              onState={(s) => {
                setEmpty(s.empty);
                setTyped(s.text);
              }}
            />
          </div>
        </Reveal>
        <Reveal i={2} className="run-side">
          <WorkSummary run={run}>
            {(!run.role || run.role === "work") && run.status === "idle" && !run.survey && run.outcome && run.outcome.state !== "waiting" &&
              <CrossReview key={run.outcome.id} id={id} resultId={run.outcome.id} />}
          </WorkSummary>
          {project?.kind === "documents" && project.path && (
            <ProjectCommands compact id={project.id} note={samePlace(run.cwd, project.path) ? undefined : `Запуск работает в своей папке ${run.cwd}, а команды идут в папке проекта: его правок там ещё нет.`} />
          )}
          <GrantLog runId={run.id} grants={run.grants ?? []} items={thread?.items ?? []} />
          <AutoLog items={thread?.items ?? []} />
          <ContextCard run={run} />
          <details className="card run-mode">
            <summary>Режим · {modes.find(m => m.value === run.mode)?.label ?? run.mode}</summary>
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
          </details>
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
