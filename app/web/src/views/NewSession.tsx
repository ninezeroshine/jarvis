// Окно запуска рабочей сессии: проект, задача, модель, уровень мышления, режим, браузер.
import { AnimatePresence, motion } from "motion/react";
import { Cpu, FolderKanban, Loader2, Play, Search, Star, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Mode, ProjectSummary, RouteView } from "../lib/types.ts";
import { BROWSER_NOTE, EFFORT_COST, effortMenu, modelBadge, routeRun, setUi, shortModelLabel, startRun, useModeOptions, useModels, useUi } from "../lib/control.ts";
import { useRoleStart } from "../lib/rolestart.ts";
import { listed, sessionPick, type OwnPick } from "../lib/tierpick.ts";
import { FallbackMenu, RouteLine } from "../ui/Fallbacks.tsx";
import { ModelsWait, StartNote, TierPick, hasTierRefs } from "../ui/ModelPick.tsx";
import { ago } from "../lib/format.ts";
import { popOpen } from "../lib/layers.ts";
import { go } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { ATTACH_HINT, Composer, type ComposerHandle, type ComposerMessage } from "../ui/Composer.tsx";
import { Segmented, SelectMenu, ease } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";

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
  // Режим, модель, мышление и резервы — из ролей «План» и «Работа», пока владелец не выбрал здесь сам (sessionPick)
  const [asked, setMode] = useState<Mode | null>(null);
  const [own, setOwn] = useState<OwnPick>({});
  const planned = useRoleStart("plan", models);
  const working = useRoleStart("work", models);
  const { mode, plan, start, model, effort, fallbacks } = sessionPick(models, { plan: planned, work: working }, own, asked);
  // До списка ядра выбирать не из чего: ни модель, ни режим, ни запуск
  const ready = listed(models);
  const setModel = (v: string) => setOwn((o) => ({ ...o, model: v }));
  const setEffort = (v: string) => setOwn((o) => ({ ...o, effort: v }));
  const setFallbacks = (v: string[]) => setOwn((o) => ({ ...o, fallbacks: v }));
  // Что будет с запуском: модель старта и причина резерва — по ответу ядра
  const [route, setRoute] = useState<RouteView | null>(null);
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
  }, [state.open]); // eslint-disable-line react-hooks/exhaustive-deps

  // Маршрут запуска спрашивается у ядра на каждую смену выбора: квоту и пригодность резерва роли и режиму знает только оно.
  // Ответ на устаревший запрос не ставится; отказ ядра — строка маршрута пропадает, запуск ответит сам
  const routeKey = `${model}\n${mode}\n${browser}\n${fallbacks.join(",")}`;
  useEffect(() => {
    if (!state.open || !model) return setRoute(null);
    let live = true;
    routeRun({ model, mode, browser: browser && browserOn, fallbacks }).then(
      (r) => live && setRoute(r),
      () => live && setRoute(null),
    );
    return () => void (live = false);
  }, [state.open, routeKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const levels = effortMenu(model, models);
  const levelHint = levels.find((l) => l.value === effort)?.hint ?? "";

  // Что выбранная модель умеет как исполнитель, говорит ядро: без браузера — не предлагаем его.
  const picked = models.find((m) => m.value === model);
  // Быстрые кнопки — по одной на уровень и, если уровень есть у нескольких программ, выбор программы рядом (ui/ModelPick.tsx);
  // «По умолчанию» и отдельные модели — в меню рядом. Ядро без уровней — первые четыре модели, как раньше
  const tiered = hasTierRefs(models);
  const quick = tiered ? [] : models.slice(0, 4);
  const allModes = useModeOptions(model);
  const modes = plan ? allModes : allModes.filter((m) => m.value !== "plan");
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
  const canStart = !!project && task.text.length >= 3 && task.ready && ready && !busy;

  /** Запуск: текст задачи и вложения отдаёт поле. Ядро отказало — окно, текст и вложения остаются как были. */
  const launch = async (m: ComposerMessage): Promise<boolean> => {
    if (!project) return false;
    setBusy(true);
    const r = await startRun({ projectId: project.id, task: m.text, model, effort, mode, attachments: m.attachments, ...(browser && browserOn ? { browser: true } : {}), fallbacks });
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
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) composer.current?.submit();
            }}
          >
            <header className="modal-head">
              <div>
                <h2>Новая сессия</h2>
                <p className="faint">Агент работает в папке проекта. Лента — вживую, решения — карточками.</p>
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
                    <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Найти папку проекта" autoFocus={!state.task} />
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
              <label>Задача</label>
              <Composer
                ref={composer}
                draftKey="new-session"
                rows={4}
                maxHeight={320}
                dropZone=".modal"
                placeholder="Например: «Обнови тексты на сайте магазина». Напиши и то, как понять, что готово: это первый промпт агента."
                hint={`${ATTACH_HINT} · картинку, PDF и небольшой текст агент увидит сразу, остальное ляжет в папку проекта`}
                initialText={state.task ?? ""}
                autoFocus
                submitOn="ctrl-enter"
                clearOn="success"
                hideSend
                canSubmit={!!project && ready && !busy}
                onSubmit={launch}
                onState={(s) => setTask({ text: s.text, ready: s.ready })}
              />
            </section>

            {ready ? (
              <>
                <section className="field">
                  <label>Модель</label>
                  <div className="model-pick-row">
                    {tiered ? <TierPick models={models} value={model} onChange={setModel} /> : <Segmented value={model} onChange={setModel} items={quick.map((m) => ({ value: m.value, label: shortModelLabel(m) }))} ariaLabel="Модель" />}
                    {(tiered || models.length > quick.length) && (
                      <SelectMenu
                        value={model}
                        onChange={setModel}
                        icon={<Cpu size={13} />}
                        ariaLabel="Все модели"
                        align="right"
                        width={296}
                        options={models.map((m) => ({
                          value: m.value,
                          label: m.label,
                          hint: m.hint,
                          // модель, которая годится только исполнителю, подписана своей программой: у неё свой лимит и свои ограничения
                          badge: m.leadWhy ? m.group : modelBadge(m),
                        }))}
                      />
                    )}
                  </div>
                  <p className="field-hint faint">{models.find((m) => m.value === model)?.hint}</p>
                  <StartNote from={start.from} changed={own.model !== undefined || own.effort !== undefined || own.fallbacks !== undefined} onReset={() => setOwn({})} />
                  <div className="ns-fallbacks">
                    <FallbackMenu models={models} chosen={model} value={fallbacks} forLead={false} ariaLabel="Резервы запуска" live onSave={setFallbacks} />
                    <span className="faint">{fallbacks.length ? "кончится квота выбранной — запуск стартует на первом подходящем" : "кончится квота выбранной — запуск не стартует до сброса"}</span>
                  </div>
                  <RouteLine route={route} waitWords="Не стартует до сброса" />
                </section>

                <section className="field">
                  <label>Мышление</label>
                  {levels.length > 1 ? (
                    <Segmented value={effort} onChange={setEffort} items={levels.map((l) => ({ value: l.value, label: l.label }))} ariaLabel="Уровень мышления" />
                  ) : (
                    <p className="field-hint faint">У этой модели уровней мышления нет.</p>
                  )}
                  <p className="field-hint faint">
                    {levelHint.charAt(0).toUpperCase() + levelHint.slice(1)}. {EFFORT_COST}
                  </p>
                </section>

                <section className="field">
                  <label>Режим</label>
                  <Segmented value={mode} onChange={setMode} items={modes.map((m) => ({ value: m.value, label: m.label }))} ariaLabel="Режим запуска" />
                  <p className="field-hint faint">{allModes.find((m) => m.value === mode)?.hint}</p>
                  {!plan && (
                    <p className="field-hint faint" role="status">
                      Режима «Сначала план» здесь нет: {picked?.group ?? "эта программа"} не умеет ждать утверждения плана и продолжать в той же сессии.
                    </p>
                  )}
                </section>
              </>
            ) : (
              <section className="field">
                <label>Модель</label>
                <ModelsWait />
              </section>
            )}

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
              <span className="faint">
                {ready ? `Тратит ${picked?.spend ?? (picked?.ownLimit ? `свой лимит ${picked.ownLimit}` : "общий недельный лимит")} · Ctrl+Enter — запустить` : "Запуск откроется, когда придёт список моделей"}
              </span>
              <button className="btn btn-primary" disabled={!canStart} onClick={() => composer.current?.submit()}>
                {busy ? <Loader2 className="spin" /> : <Play />} Запустить
              </button>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
