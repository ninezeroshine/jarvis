// Кнопки команд проекта: полный текст виден до нажатия, вывод идёт под строкой, у сервера — ссылка на его адрес. И капсула
// «идёт команда» на остальных страницах. Правила — docs/boundaries/actions.md.
import { AnimatePresence, motion } from "motion/react";
import { ChevronDown, CircleStop, Copy, ExternalLink, Loader2, Pencil, Play, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { clock, projectUrl, shortUrl, useActionLog, useActionRuns, useOwn } from "../lib/actions.ts";
import { commandRows } from "../lib/command-rows.ts";
import { act, post } from "../lib/control.ts";
import type { ActionRun, CommandList, CommandView } from "../lib/types.ts";
import { ago, plural } from "../lib/format.ts";
import { href, useRoute } from "../lib/router.ts";
import { announce, useStore } from "../lib/store.ts";
import { LoadError, ease, useNow } from "./primitives.tsx";

type Draft = { id?: string; title: string; command: string; dir: string };
const BLANK: Draft = { title: "", command: "", dir: "" };

/** note — строка под заголовком (на странице запуска: где пойдёт команда). */
export function ProjectCommands({ id, note, compact = false }: { id: string; note?: string; compact?: boolean }) {
  const runs = useActionRuns().filter((r) => r.project === id);
  const going = runs.filter((r) => r.state !== "done").length;
  // Команда кончилась — список перечитывается: «npm install» снимает подсказку о зависимостях
  const { data, error, reload, put } = useOwn<CommandList>(projectUrl(id, "actions"), going);
  const [draft, setDraft] = useState<Draft | null>(null);
  const rows = commandRows(data?.commands ?? [], runs);

  const restore = async () => {
    const next = await act(() => post<CommandList>(projectUrl(id, "actions/restore"), {}), "Команды не вернулись");
    if (next) put(next);
  };

  if (compact && data && !rows.length && !error && !data.problem) return null;
  return (
    <section className={compact ? "card pc-compact" : "card"} id="pp-commands">
      <div className="card-head">
        <div className="card-title">Команды</div>
        {compact && <a className="link" href={href.project(id, "commands")}>В проект</a>}
        {!compact && data && !draft && (
          <button className="btn btn-ghost btn-sm" onClick={() => setDraft(BLANK)}>
            <Plus /> Добавить
          </button>
        )}
      </div>
      {note && <p className="faint pc-note">{note}</p>}
      {data?.problem && <div className="kplan is-warn pc-note">{data.problem}</div>}
      {error && <LoadError title="Команды не прочитаны" error={error} onRetry={reload} stale={!!data} />}
      {!data && !error && <div className="skel" style={{ height: 96 }} />}
      {!compact && data && !draft && rows.length === 0 && (
        <div className="empty is-tight">
          <b>Команд пока нет</b>
          В папке нет сценариев, которые Jarvis узнаёт сам. Добавь свою: запуск, проверку, сборку.
        </div>
      )}
      {draft && !draft.id && data && <CommandForm id={id} draft={draft} more={data.more} onDone={(next) => (next && put(next), setDraft(null))} />}
      {rows.length > 0 && (
        <ul className="pc-list">
          {rows.map((c) =>
            draft?.id === c.id ? (
              <li key={c.id}>
                <CommandForm id={id} draft={draft} more={[]} onDone={(next) => (next && put(next), setDraft(null))} />
              </li>
            ) : (
              <CommandRow compact={compact} key={c.id} project={id} c={c} run={runs.find((r) => r.command === c.id)} onList={put} onStale={reload} onEdit={() => setDraft({ id: c.id, title: c.title, command: c.command, dir: c.dir })} />
            ),
          )}
        </ul>
      )}
      {!compact && !!data?.hidden && (
        <button className="btn btn-ghost btn-sm pc-restore" onClick={() => void restore()}>
          <RotateCcw /> Вернуть убранные: {data.hidden}
        </button>
      )}
    </section>
  );
}

function CommandRow({ project, c, run, onList, onStale, onEdit, compact }: { compact: boolean; project: string; c: CommandView; run?: ActionRun; onList: (l: CommandList) => void; onStale: () => void; onEdit: () => void }) {
  const active = !!run && run.state !== "done";
  const [open, setOpen] = useState(active);
  const [busy, setBusy] = useState(false);
  /** Почему сейчас лучше не запускать: память, процессор, занятый порт. */
  const [why, setWhy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sure, setSure] = useState(false);

  const start = async (force = false) => {
    if (preview && !window.confirm(`Запустить команду?\n\n${preview}`)) return;
    setBusy(true);
    setError(null);
    setWhy(null);
    try {
      const r = await post<{ ok: true } | { ok: false; why: string }>(projectUrl(project, "actions/start"), { command: c.id, seen: c.seen, force });
      if (r.ok) setOpen(true);
      else setWhy(r.why);
    } catch (e) {
      setError((e as Error).message);
      onStale(); // команда могла измениться: показать нынешний текст
    } finally {
      setBusy(false);
    }
  };
  const stop = async () => {
    setError(null);
    try {
      await post(projectUrl(project, "actions/stop"), { command: c.id });
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const remove = async () => {
    setSure(false);
    try {
      onList(await post<CommandList>(projectUrl(project, "actions/remove"), { command: c.id }));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const preview = compact ? [c.dir, c.command, ...c.expands.map(e => e.name + ": " + e.text)].filter(Boolean).join("\n") : undefined;
  const removeTip = c.edited ? "Вернуть предложенную команду" : c.from === "own" ? "Удалить команду" : "Убрать из списка: её можно вернуть";

  return (
    <li className="pc-row">
      <div className="pc-line">
        {active ? (
          <button className="btn pc-go" onClick={() => void stop()} disabled={run.state === "stopping"} aria-label={`Остановить: ${c.title}`}>
            {run.state === "stopping" ? <Loader2 className="spin" /> : <CircleStop />} {run.state === "stopping" ? "Останавливаю" : "Остановить"}
          </button>
        ) : (
          <button className="btn pc-go" data-tip={preview} data-tip-end aria-description={preview} onClick={() => void start()} disabled={busy}>
            {busy ? <Loader2 className="spin" /> : <Play />} {c.title}
          </button>
        )}
        <span className="pc-state" role="status">{run && <RunState run={run} title={active ? c.title : null} />}</span>
        <span className="pc-tools">
          {active && run.urls.map((u) => (
            <a key={u} className="btn btn-sm" href={u} target="_blank" rel="noreferrer">
              <ExternalLink /> {shortUrl(u)}
            </a>
          ))}
          {run && (
            <button className="btn btn-ghost btn-sm" onClick={() => setOpen(!open)} aria-expanded={open}>
              Вывод <ChevronDown className={`map-chev ${open ? "is-open" : ""}`} />
            </button>
          )}
          {!compact && !active && (
            <>
              <button className="btn btn-ghost btn-icon btn-sm" onClick={onEdit} aria-label={`Изменить: ${c.title}`} data-tip="Изменить" data-tip-end>
                <Pencil />
              </button>
              <button className="btn btn-ghost btn-icon btn-sm" onClick={() => (c.from === "own" ? setSure(true) : void remove())} aria-label={`${removeTip}: ${c.title}`} data-tip={removeTip} data-tip-end>
                {c.edited ? <RotateCcw /> : c.from === "own" ? <Trash2 /> : <X />}
              </button>
            </>
          )}
        </span>
      </div>
      {!compact && <div className="pc-text mono">
        <div>
          {c.command}
          {c.dir && <span className="faint"> · в папке {c.dir}</span>}
        </div>
        {c.expands.map((e, i) => (
          <div key={i} className="pc-expand">
            <span className="faint">{e.name}: </span>
            {e.text}
          </div>
        ))}
      </div>}
      {(!active || c.gone) && c.problem && <p className="pc-hint">{c.problem}</p>}
      {sure && (
        <div className="kplan is-warn pc-ask" role="alert">
          {c.edited ? `Твоя правка «${c.title}» пропадёт, вернётся команда из файлов проекта.` : `Команда «${c.title}» удалится насовсем.`}
          <span className="pc-ask-row">
            <button className="btn btn-sm" onClick={() => void remove()}>{c.edited ? "Вернуть предложенную" : "Удалить"}</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setSure(false)}>Оставить</button>
          </span>
        </div>
      )}
      {why && (
        <div className="kplan is-warn pc-ask" role="alert">
          {why}
          <span className="pc-ask-row">
            <button className="btn btn-sm" onClick={() => void start(true)}>Запустить всё равно</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setWhy(null)}>Не сейчас</button>
          </span>
        </div>
      )}
      {error && <div className="kplan is-bad pc-ask" role="alert">{error}</div>}
      {run?.note && <div className="kplan is-warn pc-ask">{run.note}</div>}
      <AnimatePresence initial={false}>
        {run && open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.28, ease }} style={{ overflow: "hidden" }}>
            <Output project={project} run={run} />
          </motion.div>
        )}
      </AnimatePresence>
    </li>
  );
}

/** Чем занята или чем кончилась. title — имя команды, когда на кнопке стоит «Остановить». */
function RunState({ run, title }: { run: ActionRun; title: string | null }) {
  const live = run.state === "running" || run.state === "stopping";
  const now = useNow(live ? 1000 : 60e3);
  if (live)
    return (
      <>
        <span className="dot dot-lime is-live" /> {title} · <span className="num">{clock(now - run.startedAt)}</span>
        {run.gb !== null && run.gb >= 0.1 && <span className="faint"> · {run.gb.toLocaleString("ru-RU")} ГБ</span>}
      </>
    );
  const ms = run.endedAt === null ? 0 : run.endedAt - run.startedAt;
  const took = ms < 1000 ? "меньше чем за секунду" : `за ${clock(ms)}`;
  if (run.state === "left")
    return (
      <>
        <span className="dot dot-amber" /> {title}: команда кончилась, но работает {run.left.join(", ")}
      </>
    );
  const when = run.endedAt === null ? "" : ` · ${ago(run.endedAt, now)}`;
  switch (run.outcome) {
    case "ok":
      return <>готово {took}{when}</>;
    case "stopped":
      return <>остановлена, шла {clock(ms)}{when}</>;
    case "restart":
      return <>остановлена перезапуском Jarvis</>;
    case "unknown":
      return (
        <>
          <span className="dot dot-amber" /> не знаю, остановлена ли
        </>
      );
    default:
      return (
        <>
          <span className="dot dot-coral" /> <span className="pc-bad">не прошло{run.code === null ? "" : `, код ${run.code}`}</span> {took}{when}
        </>
      );
  }
}

function Output({ project, run }: { project: string; run: ActionRun }) {
  const log = useActionLog(project, run, true);
  const box = useRef<HTMLPreElement>(null);
  const stick = useRef(true);
  useLayoutEffect(() => {
    if (stick.current && box.current) box.current.scrollTop = box.current.scrollHeight;
  }, [log.text]);
  const live = run.state === "running" || run.state === "stopping";
  return (
    <div className="pc-out">
      {log.dropped && <p className="faint pc-note">Начало вывода отброшено: показан последний кусок.</p>}
      <pre
        ref={box}
        className="mono"
        tabIndex={0}
        aria-label={`Вывод команды «${run.title}»`}
        onScroll={(e) => {
          const el = e.currentTarget;
          stick.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {log.text.replace(/^\n+/, "") || <span className="faint">{log.error ? "" : !log.loaded ? "Читаю вывод…" : live ? "Команда пока ничего не написала." : run.outcome === "restart" || run.outcome === "unknown" ? "Вывод не пережил перезапуск Jarvis." : "Вывода нет."}</span>}
      </pre>
      {log.error && <p className="pc-hint" role="alert">Вывод не читается: {log.error}</p>}
      {log.text && (
        <button
          className="btn btn-ghost btn-icon btn-sm pc-copy"
          aria-label="Скопировать вывод"
          data-tip="Скопировать вывод"
          data-tip-end
          onClick={() =>
            void navigator.clipboard.writeText(log.text).then(
              () => announce({ tone: "plain", title: "Вывод скопирован" }),
              () => announce({ tone: "coral", title: "Вывод не скопирован", detail: "Браузер не дал доступ к буферу обмена" }),
            )
          }
        >
          <Copy />
        </button>
      )}
    </div>
  );
}

function CommandForm({ id, draft, more, onDone }: { id: string; draft: Draft; more: CommandList["more"]; onDone: (next: CommandList | null) => void }) {
  const [d, setD] = useState(draft);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [all, setAll] = useState(false);
  const save = async () => {
    setBusy(true);
    setError(null);
    try {
      onDone(await post<CommandList>(projectUrl(id, "actions/save"), d));
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  const shown = all ? more : more.slice(0, 8);
  return (
    <form
      className="pc-form"
      onSubmit={(e) => (e.preventDefault(), void save())}
      onKeyDown={(e) => {
        if (e.key === "Escape") onDone(null);
      }}
    >
      {more.length > 0 && (
        <div className="pc-more">
          <span className="faint">Из файлов проекта:</span>
          {shown.map((m) => (
            <button type="button" key={`${m.dir}:${m.command}`} className="btn btn-sm mono" onClick={() => setD({ ...d, ...m })} data-tip={m.dir ? `в папке ${m.dir}` : undefined}>
              {m.command}
            </button>
          ))}
          {more.length > shown.length && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAll(true)}>
              ещё {more.length - shown.length}
            </button>
          )}
        </div>
      )}
      <label>
        <span className="faint">Подпись на кнопке</span>
        <input className="kinput" value={d.title} maxLength={40} autoFocus onChange={(e) => setD({ ...d, title: e.target.value })} placeholder="Например: Запустить" />
      </label>
      <label>
        <span className="faint">Команда</span>
        <input className="kinput mono" value={d.command} maxLength={2000} spellCheck={false} onChange={(e) => setD({ ...d, command: e.target.value })} placeholder="npm run dev" />
      </label>
      <label>
        <span className="faint">Папка внутри проекта, если не корень</span>
        <input className="kinput mono" value={d.dir} maxLength={300} spellCheck={false} onChange={(e) => setD({ ...d, dir: e.target.value })} placeholder="app" />
      </label>
      {error && <div className="kplan is-bad" role="alert">{error}</div>}
      <div className="pc-ask-row">
        <button className="btn btn-primary btn-sm" disabled={busy || !d.title.trim() || !d.command.trim()}>
          {busy && <Loader2 className="spin" />} Сохранить
        </button>
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => onDone(null)}>Отмена</button>
      </div>
    </form>
  );
}

const PILLS = 3;
/** Работающие команды на остальных страницах: где бы владелец ни был, видно, что сервер ещё идёт. */
export function RunningCommands() {
  const route = useRoute();
  const runProject = useStore((s) => (route.name === "run" ? s.snap?.runs.find((r) => r.id === route.id)?.projectId : undefined));
  const at = route.name === "project" ? route.id : runProject;
  // Капсула молчит только там, где у страницы своя строка с «Остановить»: убранный из списка проект её не показывает
  const here = useStore((s) => s.snap?.projects.find((p) => p.id === at && p.kind === "documents" && p.path)?.id);
  const list = useActionRuns().filter((r) => r.state !== "done" && r.project !== here);
  const now = useNow(1000);
  // Место снизу слева занято капсулой: странице нужен запас, чтобы последние строки из-под неё прокручивались
  const any = list.length > 0;
  useEffect(() => {
    document.documentElement.classList.toggle("has-commands", any);
    return () => document.documentElement.classList.remove("has-commands");
  }, [any]);
  if (!any) return null;
  return (
    <nav className="pc-pills" aria-label="Работающие команды">
      <AnimatePresence initial={false}>
        {list.slice(0, PILLS).map((r) => (
          <motion.a
            key={`${r.project}:${r.command}`}
            className="pc-pill"
            href={`${href.project(r.project)}?to=commands`}
            initial={{ opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 8 }}
            transition={{ duration: 0.22, ease }}
          >
            <span className={`dot ${r.state === "left" ? "dot-amber" : "dot-lime is-live"}`} />
            <span className="clip">{r.title} · {r.projectName}</span>
            <span className="num faint">{r.state === "left" ? "осталось" : clock(now - r.startedAt)}</span>
          </motion.a>
        ))}
      </AnimatePresence>
      {list.length > PILLS && <span className="pc-pill faint">и ещё {list.length - PILLS} {plural(list.length - PILLS, ["команда", "команды", "команд"])}</span>}
    </nav>
  );
}
