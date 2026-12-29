// Окно запуска рабочей сессии: проект, задача, модель, уровень мышления, режим, браузер.
import { AnimatePresence, motion } from "motion/react";
import { FolderKanban, Loader2, Play, Search, Star, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectSummary } from "../lib/types.ts";
import { BROWSER_NOTE, setUi, startRun, useModels, useUi } from "../lib/control.ts";
import { LaunchFields, spendWords, useLaunchPick } from "../ui/LaunchPick.tsx";
import { ago } from "../lib/format.ts";
import { popOpen } from "../lib/layers.ts";
import { atDesk, touch } from "../lib/phone.ts";
import { go } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { ATTACH_HINT, Composer, type ComposerHandle, type ComposerMessage } from "../ui/Composer.tsx";
import { ease } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";
import { WordChip } from "../ui/UltraCode.tsx";

const NONE_P: ProjectSummary[] = [];

export function NewSession() {
  const state = useUi((s) => s.newSession);
  const models = useModels();
  // Селектор должен возвращать стабильную ссылку: новый [] на каждый вызов зацикливает useSyncExternalStore.
  const loaded = useStore((s) => s.snap?.projects);
  const projects = loaded ?? NONE_P;
  // Браузер предлагается, только когда владелец включил его в настройках
  const browserOn = useStore((s) => s.snap?.settings?.browser?.on) === true;
  const [browser, setBrowser] = useState(false);
  const [projectId, setProjectId] = useState<string | null>(null);
  const [q, setQ] = useState("");
  // Что набрано в поле «Задача»: текст и готовность (загрузки закончились, ошибок в лотке нет) сообщает само поле
  const [task, setTask] = useState({ text: "", ready: false });
  const pick = useLaunchPick(models, { on: state.open, browser: browser && browserOn, text: task.text });
  const { mode, model, effort, fallbacks, ready, picked, setOwn } = pick;
  const [busy, setBusy] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const close = () => setUi({ newSession: { open: false } });
  // Пока ядро отвечает на запуск, окно не закрывается: иначе запущенная задача осталась бы черновиком на следующий раз
  const dismiss = () => !busy && close();

  // Esc слушается на окне браузера: щелчок по пустому месту уводит фокус из диалога, и клавиша до него не дошла бы
  useEffect(() => {
    if (!state.open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !popOpen() && dismiss();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [state.open, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  // Набранная задача переживает закрытие окна черновиком поля (draftKey), выбранный режим — тоже; остальное начинается заново
  useEffect(() => {
    if (!state.open) return;
    setProjectId(state.projectId ?? null);
    setTask({ text: state.task ?? "", ready: false });
    setQ("");
    setBusy(false);
    setBrowser(false);
    setOwn({});
    pick.resetModes();
  }, [state.open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Что выбранная модель умеет как исполнитель, говорит ядро: без браузера — не предлагаем его.
  useEffect(() => {
    if (picked?.browser === false && browser) setBrowser(false);
  }, [picked?.browser]); // eslint-disable-line react-hooks/exhaustive-deps

  const candidates = useMemo(() => {
    const n = q.trim().toLowerCase();
    return projects
      .filter((p) => p.path && (p.kind === "documents" || p.kind === "external") && (n ? p.name.toLowerCase().includes(n) : p.status !== "archived"))
      .slice(0, n ? 12 : 8);
  }, [projects, q]);
  const project = projects.find((p) => p.id === projectId) ?? null;
  // Чего не хватает для запуска: словами в подвале, а кнопка ставит курсор туда, где это заполнить
  const search = useRef<HTMLInputElement>(null);
  const need = !project ? "Выбери проект" : task.text.length < 3 ? "Напиши задачу" : !ready ? "Запуск откроется, когда придёт список моделей" : !task.ready && !busy ? "Задача ещё не готова: идёт загрузка, диктовка или файл с ошибкой" : null;
  const start = () => {
    if (busy) return;
    if (!project) search.current?.focus();
    else if (task.text.length < 3) composer.current?.focus();
    else if (!need) composer.current?.submit();
  };

  /** Запуск: текст задачи и вложения отдаёт поле. Ядро отказало — окно, текст и вложения остаются как были. */
  const launch = async (m: ComposerMessage): Promise<boolean> => {
    if (!project) return false;
    setBusy(true);
    const r = await startRun({ projectId: project.id, task: m.text, codexBrief: state.codex, model, effort, long: pick.isLong ? pick.budget.budget : undefined, modes: pick.modes, turn: pick.turn, mode, attachments: m.attachments, ...(browser && browserOn ? { browser: true } : {}), fallbacks });
    setBusy(false);
    if (!r?.runId) return false;
    close();
    go(`#/r/${r.runId}`);
    return true;
  };

  return (
    <AnimatePresence>
      {state.open && (
        <motion.div className="modal-back" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} onMouseDown={dismiss}>
          <motion.div
            className="modal"
            role="dialog"
            aria-label="Новая сессия"
            initial={{ opacity: 0, y: 14, scale: 0.985, filter: "blur(8px)" }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
            exit={{ opacity: 0, y: 8, scale: 0.99, filter: "blur(4px)" }}
            transition={{ duration: 0.28, ease }}
            onMouseDown={(e) => e.stopPropagation()}
            // До поля «Задача»: само оно на Ctrl+Enter без проекта промолчало бы
            onKeyDownCapture={(e) => {
              if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
              e.preventDefault();
              e.stopPropagation();
              start();
            }}
          >
            <header className="modal-head">
              <div>
                <h2>{state.codex ? "Продолжить в новой сессии" : "Новая сессия"}</h2>
                <p className="faint">{state.codex ? "Проверь папку и поправь выжимку. Исходная сессия Codex останется без изменений." : "Агент работает в папке проекта. Лента — вживую, решения — карточками."}</p>
              </div>
              <button className="btn btn-ghost btn-icon" onClick={dismiss} aria-label="Закрыть">
                <X />
              </button>
            </header>

            <section className="field">
              <label>Проект</label>
              {project ? (
                <div className="picked">
                  <FolderKanban size={16} />
                  <span className="picked-name">{project.name}</span>
                  <span className="mono faint clip">{project.path}</span>
                  <button className="btn btn-ghost btn-sm" onClick={() => setProjectId(null)}>
                    сменить
                  </button>
                </div>
              ) : (
                <div className="picker">
                  <label className="search">
                    <Search />
                    <input ref={search} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Найти папку проекта" autoFocus={!touch()} />
                  </label>
                  <div className="picker-list">
                    {candidates.map((p) => (
                      <button key={p.id} className="picker-item" onClick={() => setProjectId(p.id)}>
                        <span className="clip">
                          {p.status === "pinned" && <Star size={12} className="lime" style={{ display: "inline", verticalAlign: "-1px", marginRight: 5 }} />}
                          {p.name}
                        </span>
                        {p.stage && <span className="chip chip-ghost">этап {p.stage[0]}/{p.stage[1]}</span>}
                        <span className="faint">{ago(p.lastAt)}</span>
                      </button>
                    ))}
                    {candidates.length === 0 &&
                      (loaded ? (
                        <div className="empty">{q.trim() ? "Такой папки нет" : "Проектов пока нет: ядро ищет их в папке проектов"}</div>
                      ) : (
                        <SnapshotWait title="Проекты не загрузились">
                          <div className="empty" role="status">
                            Загружаю проекты…
                          </div>
                        </SnapshotWait>
                      ))}
                  </div>
                </div>
              )}
            </section>

            <section className="field">
              <label>{state.codex ? "Выжимка из Codex и задача" : "Задача"}</label>
              <Composer
                ref={composer}
                draftKey={state.task || state.codex ? undefined : "new-session"}
                suggest={project ? `project=${encodeURIComponent(project.id)}&model=${encodeURIComponent(model)}` : undefined}
                rows={state.codex ? 9 : 4}
                maxHeight={320}
                dropZone=".modal"
                placeholder="Например: «Обнови тексты на сайте магазина». Напиши и то, как понять, что готово: это первый промпт агента."
                hint={`${ATTACH_HINT} · картинку, PDF и небольшой текст агент увидит сразу, остальное ляжет в папку проекта`}
                initialText={state.task ?? ""}
                autoFocus={!!project}
                submitOn="ctrl-enter"
                clearOn="success"
                hideSend
                canSubmit={!!project && ready && !busy}
                onSubmit={launch}
                onState={(s) => setTask({ text: s.text, ready: s.ready })}
              />
              <WordChip word={pick.word} onToggle={pick.toggleWord} />
            </section>

            <LaunchFields models={models} pick={pick} />

            {browserOn && picked?.browser !== false && (
              <section className="field">
                <label>Браузер</label>
                <button type="button" className={`switch-btn ${browser ? "is-on" : ""}`} onClick={() => setBrowser(!browser)} aria-pressed={browser}>
                  <span className="switch-track"><i /></span>
                  <span>{browser ? "с браузером" : "без браузера"}</span>
                </button>
                <p className="field-hint faint">{BROWSER_NOTE}</p>
              </section>
            )}

            <footer className="modal-foot">
              <span className={need ? "amber" : "faint"} role="status">
                {need ?? `Тратит ${spendWords(picked)}${atDesk(" · Ctrl+Enter — запустить")}`}
              </span>
              <button className="btn btn-primary" aria-disabled={!!need || busy} onClick={start}>
                {busy ? <Loader2 className="spin" /> : <Play />} Запустить
              </button>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
