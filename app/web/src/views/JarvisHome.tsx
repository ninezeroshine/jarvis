// Главный экран Jarvis: спокойный разговор с помощником по центру и компактная колонка фокуса справа.
// Вся телеметрия и графики сохранены во вкладке «Монитор» (#/monitor).
import { AnimatePresence, motion } from "motion/react";
import {
  ArrowUpRight,
  Bot,
  Brain,
  Cpu,
  FolderKanban,
  Hourglass,
  ClipboardList,
  ListChecks,
  Loader2,
  MessageSquarePlus,
  PenLine,
  Play,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Send,
  Sparkles,
  Star,
  Sun,
  Wand2,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectSummary } from "../lib/types.ts";
import { completeTask, ensureThread, interruptRun, loadThread, openFocusPicker, openNewSession, queuedWords, runModelLabel, updateSettings, useModels, useThread, useUi } from "../lib/control.ts";
import { SENIOR, askLead, handoffLead, leadDot, leadDraft, leadProjects, leadStateText, markSeen, newLeadThread, openCardsOf, setActiveLead, setLeadAccess, useLead, useLeadName, useLeadRun, useLeads } from "../lib/leads.ts";
import { agentRows, ctxWindowOf, heavyTalk, leadHref, leadName, leadOf } from "../lib/derive.ts";
import { ago, tok } from "../lib/format.ts";
import { go, href } from "../lib/router.ts";
import { sentLead, toWhom } from "../lib/review.ts";
import { useLeadPick } from "../lib/rolestart.ts";
import { useStore } from "../lib/store.ts";
import { RunThread } from "../ui/RunThread.tsx";
import { SubscriptionFuel } from "../ui/SubscriptionFuel.tsx";
import { ATTACH_HINT, Composer, type ComposerHandle, type ComposerMessage } from "../ui/Composer.tsx";
import { SavedReviewRow } from "../ui/SavedReviewRow.tsx";
import { HandoffChip } from "../ui/HandoffChip.tsx";
import { AlarmChip } from "../ui/AlarmChip.tsx";
import { JarvisPrefs } from "../ui/JarvisPrefs.tsx";
import { ACCESS_MENU, AUTONOMY_MENU, changeLeadFallbacks, useEffortMenu, useModelMenu } from "../ui/settings/jarvis.tsx";
import { FallbackMenu, fallbacksLabel } from "../ui/Fallbacks.tsx";
import { ACCESS, type Access } from "../../../core/access.ts";
import { CloseLead, LeadRoute, LeadTabs, LeadZone, NewLeadButton, useScrollMemory } from "../ui/LeadTabs.tsx";
import { LoadError, Reveal, SelectMenu, SwapText, ease, useNow } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";
import { MenuButton, menuProps, useReplyTarget } from "../ui/ContextMenu.tsx";

const isNothing = (s: string | null | undefined) => !s || /^ничего/i.test(s.trim());

/** Вступление пустого разговора помощника: «по проектам A, B» / «по проекту A» / «с общей картиной проектов». */
const leadZoneWords = (names: string[]) => (names.length > 1 ? ` по проектам ${names.join(", ")}` : names.length ? ` по проекту ${names[0]}` : " с общей картиной проектов");

interface Starter {
  id: string;
  icon: typeof Sun;
  label: string;
  hint: string;
  send?: string;
  fill?: string;
  /** Только у Джарвиса: обход, порядок в проектах и правки самого Jarvis ведёт старший. */
  senior?: true;
}

const STARTERS: Starter[] = [
  { id: "pass", senior: true, icon: Sun, label: "Утренний обход", hint: "кто ждёт, лимит, что зависло и чем заняться", send: "Обход" },
  { id: "today", icon: ListChecks, label: "Что сделать сегодня?", hint: "2–3 варианта с рекомендацией", send: "Что мне сделать сегодня? Предложи 2–3 варианта на выбор, рекомендуемый первым." },
  { id: "delegate", icon: Bot, label: "Делегируй задачу…", hint: "отправит агента в нужный проект и вернётся с итогом", fill: "Разберись в проекте " },
  {
    id: "sort",
    senior: true,
    icon: FolderKanban,
    label: "Наведи порядок в проектах",
    hint: "разберёт папки на ключевые и архивные",
    send: "Посмотри мои проекты и предложи, какие держать в фокусе, а какие старые эксперименты и гайды убрать в архив. Сначала покажи список на подтверждение, после моего согласия примени.",
  },
  {
    id: "evolve",
    senior: true,
    icon: Wand2,
    label: "Улучши себя",
    hint: "исследует интерфейс и код Jarvis и предложит идеи",
    send: "Исследуй сам Jarvis: интерфейс, журнал идей и недавние трения в работе со мной. Предложи 2–3 конкретных улучшения и дай выбрать кнопками.",
  },
  { id: "find", icon: Search, label: "Найди обсуждение…", hint: "поиск по истории прошлых сессий", fill: "Найди обсуждение про " },
];

/**
 * leadId — чей разговор на экране: Джарвис (#/) или помощник (#/a/<id>). Смена вкладки страницу не перемонтирует:
 * по id ведущего пересоздаются лента, поле ввода и тело разговора, а прокрутка каждого возвращается из памяти.
 * at — шаг разговора из ссылки (?at=<шаг>): лента прокручивает к нему и подсвечивает.
 */
export function JarvisHome({ at, lead: routeLead }: { at?: string; lead?: string }) {
  const leadId = routeLead ?? SENIOR;
  const snap = useStore((s) => s.snap);
  const leads = useLeads();
  const lead = useLead(leadId);
  const senior = leadId === SENIOR;
  const run = useLeadRun(leadId);
  const thread = useThread(run?.id ?? null);
  const focusDock = useUi((s) => s.focusDock);
  const now = useNow(30e3);

  const [empty, setEmpty] = useState(true);
  const [attached, setAttached] = useState<ProjectSummary | null>(null);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const body = useRef<HTMLDivElement>(null);

  const settings = snap?.settings ?? null;
  const name = useLeadName(leadId);
  const coreDown = useStore((s) => !s.snap && !!s.error);
  const working = run?.status === "working";
  const heavyCtx = heavyTalk(run?.ctx, snap);
  const ctxWindow = ctxWindowOf(run, snap);
  const ctxPct = run?.ctx && ctxWindow ? Math.min(100, Math.round((run.ctx / ctxWindow) * 100)) : 0;
  // Помощника нет в снимке, хотя снимок пришёл: закрыт или адрес чужой. Пока снимка нет — это загрузка, а не «не найден».
  const missing = !senior && !!snap && !lead;
  // Снимка ещё нет или у разговора есть id, а запуска или ленты нет — загрузка, а не пустой разговор с подсказками
  const loadingThread = !snap || !!lead?.runId && (!run || (!thread?.loaded && !thread?.error));

  // Открытая вкладка — адресат строки внизу и боковой панели на других страницах; её ответы прочитаны
  useEffect(() => {
    if (lead) setActiveLead(lead.id);
  }, [lead?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (lead) markSeen(lead.id, Math.max(Date.now(), lead.turnEndedAt ?? 0));
  }, [lead?.id, lead?.turnEndedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  // Чип проекта и раскрытые настройки относятся к разговору: при смене вкладки сбрасываются
  useEffect(() => {
    setAttached(null);
    setPrefsOpen(false);
    setEmpty(true);
  }, [leadId]);

  useEffect(() => {
    if (run) ensureThread(run.id);
  }, [run?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    requestAnimationFrame(() => composer.current?.focus());
  }, [focusDock, leadId]);

  useScrollMemory(leadId, body, !!run && !!thread?.loaded && thread.items.length > 0);

  /** Сообщение из поля ввода. Ядро не приняло — поле само вернёт текст и вложения, а здесь возвращается чип проекта. */
  const send = async (m: ComposerMessage): Promise<boolean> => {
    const project = attached;
    const head = project ? `[Я говорю про проект ${project.name}, страница #/p/${project.id}]` : "";
    setAttached(null);
    const ok = (await askLead(leadId, [head, m.text].filter(Boolean).join("\n"), m.attachments)) !== null;
    if (!ok) setAttached(project);
    return ok;
  };

  // «Объясни проще» с плашки выделения — тот же send, что у поля, вместе с чипом проекта, если он стоит; отказ ядра —
  // текст дописывается в поле, набранное остаётся
  useReplyTarget(run?.id, {
    put: (t) => composer.current?.append(t),
    send: async (t) => {
      if (!(await send({ text: t, attachments: [] }))) composer.current?.append(t);
    },
  });

  /** Готовая фраза (быстрый шаг, подсказка) уходит сразу, мимо поля; при отказе ядра оказывается в поле. */
  const sendNow = async (text: string) => {
    if (!(await send({ text, attachments: [] }))) composer.current?.setText(text);
  };

  const attachProject = (p: ProjectSummary) => {
    setAttached(p);
    requestAnimationFrame(() => composer.current?.focus());
  };

  // Модель и мышление Джарвиса — в его роли, помощника — в его профиле (меняются через /api/leads/:id)
  const { model: modelValue, effort: effortValue, fallbacks } = useLeadPick(lead, senior);
  const { options: modelOptions, change: onModelChange, footer: modelMenuFooter } = useModelMenu(modelValue, undefined, lead);
  const effortMenu = useEffortMenu(modelValue, effortValue, undefined, lead, run?.appliedEffort);
  const starters = senior ? STARTERS : STARTERS.filter((s) => !s.senior);
  // Уровень допуска вкладки: с ним идут её разговор и исполнители. Турбо — после подтверждения с последствием
  const access: Access = lead?.access ?? "normal";
  const onAccessChange = async (next: Access) => {
    if (next === access) return;
    if (next === "turbo") {
      const open = openCardsOf(leadId, snap?.runs ?? []);
      const ok = globalThis.confirm(
        `Турбо для вкладки «${name}»: исполнители перестанут спрашивать о push, деплое, серверах и удалении — всё пойдёт само, строкой в ленте.` +
          (open ? ` Открытые карточки (${open}) закроются разрешением сразу.` : "") +
          " Останутся выдача ключей и повышение полномочий; ключи из хранилища и настройки Jarvis закрыты всегда. Включить?",
      );
      if (!ok) return;
    }
    await setLeadAccess(leadId, next);
  };

  const pinnedProjects = useMemo(
    () => (snap?.projects ?? []).filter((p) => p.kind === "documents" && p.status === "pinned"),
    [snap?.projects],
  );
  const fallbackProjects = useMemo(
    () => (snap?.projects ?? []).filter((p) => p.kind === "documents" && p.status !== "archived").slice(0, 5),
    [snap?.projects],
  );
  const shownProjects = pinnedProjects.length ? pinnedProjects : fallbackProjects;

  const agents = useMemo(() => agentRows(snap?.live, snap?.runs), [snap?.live, snap?.runs]);
  // Сохранённые в разборе пункты уже разобраны: они ждут моего следующего сообщения и в «От тебя» не висят
  const waitingAll = useMemo(() => (snap?.tasks ?? []).filter((t) => !t.done && t.section === "Жду"), [snap?.tasks]);
  // Отправленные в разборе ждут хода ведущего: видны с пометкой, в счёт «от тебя» не идут
  const waitingTasks = useMemo(() => waitingAll.filter((t) => !t.saved && !sentLead(t, leads)), [waitingAll, leads]);
  const sentTasks = useMemo(() => waitingAll.filter((t) => !!sentLead(t, leads)), [waitingAll, leads]);
  const shownTasks = useMemo(() => [...waitingTasks, ...sentTasks], [waitingTasks, sentTasks]);
  const savedCount = waitingAll.filter((t) => t.saved).length;
  // Открытые листы опроса — Джарвиса и исполнителей: строка на каждый над задачами «Жду», свежие сверху
  const sheets = useMemo(() => (snap?.runs ?? []).filter((r) => !!r.survey).sort((a, b) => b.updatedAt - a.updatedAt), [snap?.runs]);
  // Лист ведущего открытой вкладки лежит в разговоре на этом же экране: клик прокручивает к нему, а не переходит по адресу.
  // Лист другого ведущего — переход на его вкладку.
  const openChatSheet = (e: React.MouseEvent, id: string) => {
    const el = document.querySelector(`[data-survey="${CSS.escape(id)}"]`);
    if (!el) return;
    e.preventDefault();
    el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  };
  const models = useModels();
  const pname = (id: string | null) => (id ? (snap?.projects.find((p) => p.id === id)?.name ?? id) : "—");

  return (
    <div className="page jhome">
      {/* ---------- Центр: разговор ведущего — Джарвиса или помощника ---------- */}
      <Reveal as="section" className="card jhome-chat">
        <LeadTabs current={leadId} onPick={(id) => go(leadHref(id))} />
        {missing ? (
          <div className="lead-missing" role="status">
            <span className="drawer-orb" />
            <h1>Помощник закрыт или не найден</h1>
            <p className="muted">Его вкладки больше нет. Разговор, если он был, остался в истории сессий.</p>
            <a className="btn" href="#/">
              К Джарвису
            </a>
          </div>
        ) : (
          <>
        <header className="jhome-head">
          <span className={leadDot(lead)} />
          <div className="drawer-title">
            <span>{name}</span>
            <SwapText className="faint" text={coreDown ? "ядро не отвечает" : leadStateText(lead, run, "готов — слушаю тебя", loadingThread)} />
          </div>
          <div className="jhome-head-actions">
            {/* «+» живёт в полосе вкладок; пока помощников нет и полосы нет — здесь */}
            {leads.length < 2 && <NewLeadButton label />}
            {/* Проекты и зона помощника — меню в шапке: выбор сохраняется, когда меню закрыто */}
            {lead && !lead.senior && <LeadZone lead={lead} />}
            {run?.ctx ? (
              <button
                type="button"
                className={`ctx-pill ${heavyCtx ? "is-heavy" : ""}`}
                onClick={() => !working && void handoffLead(leadId)}
                disabled={working}
                data-tip-below
                data-tip-end
                data-tip={heavyCtx ? "Контекст подрос — нажми для пересменки: сохранит память в файлы и очистит контекст" : `Контекст ${ctxPct}% окна — нажми для тихой пересменки`}
              >
                <RotateCcw size={12} />
                <span className="num">{tok(run.ctx)}</span>
                <span className="ctx-pill-bar" aria-hidden>
                  <i style={{ width: `${Math.max(4, ctxPct)}%` }} />
                </span>
              </button>
            ) : null}
            {/* Короткая панель общих настроек — у Джарвиса; полная — #/settings */}
            {senior && (
              <button
                type="button"
                className={`btn btn-ghost btn-icon ${prefsOpen ? "is-active" : ""}`}
                onClick={() => setPrefsOpen(!prefsOpen)}
                aria-expanded={prefsOpen}
                aria-label="Настройки Джарвиса"
                data-tip-below
                data-tip-end
                data-tip="Модель и мышление Джарвиса, порог старшей модели, обход; остальное — «Все настройки»"
              >
                <SlidersHorizontal />
              </button>
            )}
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => void newLeadThread(leadId)}
              data-tip-below
              data-tip-end
              data-tip="Начать чистый разговор (память в файлах сохранится)"
            >
              <MessageSquarePlus size={14} /> Новый
            </button>
            {lead && !lead.senior && <CloseLead lead={lead} />}
          </div>
        </header>

        {senior && <JarvisPrefs open={prefsOpen} settings={settings} />}

        <div key={leadId} ref={body} className="jhome-body" data-scroll>
          {at && thread?.loaded && !thread.items.some((x) => x.k === "tool" && x.id === at) && (
            <div className="th-note tone-amber run-miss" role="status">
              Шага из ссылки нет в этом разговоре: он был в прошлом разговоре или журнал его уже не хранит (последние 600 событий).
            </div>
          )}
          {run && thread && thread.items.length > 0 ? (
            <RunThread runId={run.id} items={thread.items} working={working} doing={run.doing} quiet onReuse={(t) => composer.current?.setText(t)} focusStep={at} />
          ) : run && thread?.error ? (
            <LoadError title="Разговор не загрузился" error={thread.error} onRetry={() => void loadThread(run.id)} />
          ) : loadingThread ? (
            <SnapshotWait title="Разговор не загрузился">
              <div className="lead-loading faint" role="status">
                <Loader2 size={14} className="spin" /> Загружаю разговор…
              </div>
            </SnapshotWait>
          ) : (
            <div className="jhome-empty">
              <div className="jhome-intro">
                <span className="drawer-orb" />
                <div>
                  <h1>Чем займёмся?</h1>
                  {senior ? (
                    <p className="muted">
                      Просто выгружай мысли и задачи. Я держу карту твоих проектов в лёгком контексте, сам отправляю агентов в код и возвращаюсь с коротким итогом и решениями прямо сюда.
                    </p>
                  ) : (
                    <p className="muted">
                      {name} — помощник{leadZoneWords(leadProjects(lead, snap?.projects ?? []).map((p) => p.name))}. Своя модель и свои исполнители; память с Джарвисом общая.
                      {lead?.about ? ` ${lead.about}` : ""}
                    </p>
                  )}
                </div>
              </div>
              <div className="jhome-starters">
                {starters.map((q) => (
                  <button
                    key={q.id}
                    type="button"
                    className="drawer-q"
                    onClick={() => (q.send ? void sendNow(q.send) : q.fill ? composer.current?.setText(q.fill) : undefined)}
                  >
                    <q.icon size={16} strokeWidth={1.8} />
                    <span>{q.label}</span>
                    <span className="faint">{q.hint}</span>
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>

        <footer className="jhome-foot">
          <AnimatePresence initial={false}>
            {run?.suggestion && empty && !working && (
              <motion.div
                className="suggest-row"
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 4 }}
                transition={{ duration: 0.2, ease }}
              >
                <button type="button" className="drawer-suggest suggest-send" onClick={() => void sendNow(run.suggestion!)}>
                  <Sparkles size={13} />
                  <span className="clip">{run.suggestion}</span>
                  <span className="suggest-cta">отправить</span>
                </button>
                <button
                  type="button"
                  className="suggest-edit"
                  onClick={() => composer.current?.setText(run.suggestion!)}
                  aria-label="Подставить в поле ввода"
                  data-tip-end
                  data-tip="Подставить в поле ввода"
                >
                  <PenLine size={12} />
                </button>
              </motion.div>
            )}
            {attached && (
              <motion.div
                className="attached-row"
                initial={{ opacity: 0, y: 4 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 4 }}
                transition={{ duration: 0.16, ease }}
              >
                <span className="chip chip-lime">
                  <Star size={11} />
                  {attached.name}
                  <button type="button" className="chip-x" onClick={() => setAttached(null)} aria-label="Убрать контекст проекта">
                    <X size={11} />
                  </button>
                </span>
                <span className="faint" style={{ fontSize: "var(--t-12)" }}>
                  контекст проекта уйдёт с сообщением
                </span>
              </motion.div>
            )}
          </AnimatePresence>

          <SavedReviewRow leadId={leadId} />
          <HandoffChip leadId={leadId} />
          <AlarmChip leadId={leadId} />
          {/* Черновик у каждой вкладки свой */}
          <Composer
            key={leadId}
            ref={composer}
            draftKey={leadDraft(leadId, true)}
            className="jhome-composer"
            dropZone=".jhome-chat"
            placeholder={
              working ? "Можно писать — сообщение уйдёт следующим…" : attached ? `Что сделать в ${attached.name}?` : senior ? "Скажи Джарвису задачу, мысль или попроси что-то проверить…" : lead ? `Задача или мысль для помощника ${name}…` : "Задача или мысль для помощника…"
            }
            hint={ATTACH_HINT}
            working={working}
            onStop={() => run && void interruptRun(run.id)}
            onSubmit={send}
            onState={(s) => setEmpty(s.empty)}
          />

          <div className="jhome-controls">
            {/* До снимка выбор неизвестен: меню показало бы модель, на которой разговор не идёт */}
            {snap && (
              <SelectMenu
                value={modelValue}
                onChange={(v) => void onModelChange(v)}
                options={modelOptions}
                icon={<Cpu size={13} />}
                ariaLabel={senior ? "Модель Джарвиса" : `Модель помощника ${name}`}
                side="up"
                width={296}
                footer={modelMenuFooter}
              />
            )}
            {/* Резервы вкладки: у Джарвиса — в его роли, у помощника — в профиле */}
            {fallbacks !== undefined && (
              <FallbackMenu
                models={models}
                chosen={modelValue}
                value={fallbacks}
                forLead
                ariaLabel={senior ? "Резервы Джарвиса" : `Резервы помощника ${name}`}
                side="up"
                onSave={(next) => changeLeadFallbacks(next, fallbacksLabel(models, next), undefined, lead)}
              />
            )}
            {(settings || lead) && (
              <SelectMenu value={effortValue} onChange={(v) => void effortMenu.change(v)} options={effortMenu.options} icon={<Brain size={13} />} ariaLabel={senior ? "Уровень мышления Джарвиса" : `Уровень мышления помощника ${name}`} side="up" width={300} />
            )}
            {lead && (
              <SelectMenu
                value={access}
                onChange={(v) => void onAccessChange(v)}
                options={ACCESS_MENU}
                icon={ACCESS_MENU.find((o) => o.value === access)?.icon}
                ariaLabel={senior ? "Уровень допуска Джарвиса" : `Уровень допуска помощника ${name}`}
                className={access === "turbo" ? "access-turbo" : undefined}
                tip={ACCESS[access].tip}
                side="up"
                width={340}
              />
            )}
            {/* Автономность — общая настройка, её меняют у Джарвиса */}
            {settings && senior && (
              <SelectMenu
                value={settings.autonomy}
                onChange={(v) => void updateSettings({ autonomy: v })}
                options={AUTONOMY_MENU}
                ariaLabel="Автономность Джарвиса"
                side="up"
                width={310}
              />
            )}
            <button type="button" className="btn btn-ghost btn-sm jhome-new-sess" onClick={() => openNewSession(attached?.id)} data-tip-end data-tip="Запустить рабочую сессию в проекте напрямую">
              <Play size={12} /> Сессия
            </button>
          </div>
          {/* Под выбором модели: на какой модели пойдёт следующий ход, если не на выбранной, почему и когда выбор откроется */}
          <LeadRoute lead={lead} />
        </footer>
          </>
        )}
      </Reveal>

      {/* ---------- Справа: компактная колонка фокуса ---------- */}
      {!snap ? (
        // Причина и «Повторить» — в разговоре рядом: второй раз о том же сбое не говорим
        <aside className="jhome-side" aria-label="Фокус" aria-busy>
          <div className="card skel" style={{ height: 220 }} />
          <div className="card skel" style={{ height: 120 }} />
        </aside>
      ) : (
      <aside className="jhome-side" aria-label="Фокус">
        <Reveal i={1} as="section" className="card jside-card">
          <div className="jside-head">
            <span className="card-title">
              <Star size={14} className="lime" /> {pinnedProjects.length ? "В фокусе" : "Активные проекты"}
            </span>
            <button type="button" className="btn btn-ghost btn-sm" onClick={openFocusPicker}>
              {pinnedProjects.length ? "Настроить" : "Выбрать 5–8"}
            </button>
          </div>
          {!pinnedProjects.length && (
            <p className="jside-hint faint">
              {shownProjects.length ? "Отметь свои главные проекты — остальные не будут шуметь." : "Проектов пока нет: ядро ищет их в папке проектов."}
            </p>
          )}
          <ul className="jside-list">
            {shownProjects.map((p) => {
              const needsYou = p.brief?.you && !isNothing(p.brief.you);
              const isAttached = attached?.id === p.id;
              return (
                <li key={p.id} className={`jside-proj ${isAttached ? "is-attached" : ""}`} {...menuProps("project", p)}>
                  <a href={href.project(p.id)} className="jside-proj-main">
                    <span className="jside-proj-top">
                      <span className={`dot ${needsYou ? "dot-amber" : p.lastAt && now - p.lastAt < 7 * 86400e3 ? "dot-lime" : ""}`} />
                      <span className="jside-proj-name clip">{p.name}</span>
                      {p.stage && <span className="faint num jside-stage">{p.stage[0]}/{p.stage[1]}</span>}
                    </span>
                    <span className="faint clip jside-proj-sub">
                      {needsYou ? `от тебя: ${p.brief!.you}` : (p.brief?.now ?? p.where ?? p.about ?? ago(p.lastAt, now))}
                    </span>
                  </a>
                  <button
                    type="button"
                    className={`jbar-icon ${isAttached ? "is-on" : ""}`}
                    onClick={() => attachProject(p)}
                    aria-label={senior ? `Спросить Джарвиса про ${p.name}` : `Спросить помощника ${name} про ${p.name}`}
                    data-tip-below
                    data-tip-end
                    data-tip={`Прикрепить ${p.name} к сообщению`}
                  >
                    <Sparkles size={13} />
                  </button>
                  <MenuButton kind="project" subject={p} label={p.name} className="is-inline" />
                </li>
              );
            })}
          </ul>
          <div className="jside-foot">
            <a className="faint link" href={href.projects()}>
              Все проекты <ArrowUpRight size={12} />
            </a>
          </div>
        </Reveal>

        <Reveal i={2} as="section" className="card jside-card">
          <div className="jside-head">
            <span className="card-title">Агенты</span>
            <span className="faint num" style={{ fontSize: "var(--t-12)" }}>
              {agents.working} раб. · {agents.waiting} ждут{agents.queued ? ` · ${agents.queued} ждут старта` : ""}
            </span>
          </div>
          {agents.rows.length === 0 ? (
            <p className="faint" style={{ fontSize: "var(--t-12)" }}>
              Сейчас тихо — агенты отдыхают.
            </p>
          ) : (
            <ul className="jside-list">
              {agents.rows.map(({ key, state, run: w, live: l }) =>
                w ? (
                  <li key={key} className="menu-host" {...menuProps("run", w)}>
                    <a href={href.run(w.id)} className="jside-agent">
                      <span className={`dot ${state === "waiting" ? "dot-amber" : state === "queued" ? "" : "dot-lime is-live"}`} />
                      <span className="jside-agent-body">
                        <span className="clip">{pname(w.projectId)} · {w.title}{leadOf(w) !== SENIOR ? ` · ${leadName(leadOf(w), leads)}` : ""}</span>
                        <span className={`clip ${state === "waiting" ? "amber" : "faint"}`}>
                          {state === "waiting" ? (w.pending > 0 ? "ждёт решения (можно ответить в чате)" : w.survey ? `ждёт твоих ответов на опрос «${w.survey.title}»` : "ждёт решения") : state === "queued" ? queuedWords(w) : (w.doing ?? "работает…")}
                        </span>
                        <span className="faint clip">
                          {runModelLabel(w, models)}
                          {w.access && w.access !== "normal" && <span className={w.access === "turbo" ? "amber" : undefined}> · {ACCESS[w.access].label}</span>}
                          {w.softStop?.kind === "limit" && <span className="amber" data-tip={w.softStop.why}> · остановлен по лимиту</span>}
                        </span>
                      </span>
                      <ArrowUpRight size={13} className="faint" />
                    </a>
                    <MenuButton kind="run" subject={w} label={w.title} />
                  </li>
                ) : l ? (
                  <li key={key}>
                    <a href={href.session(l.sessionId)} className="jside-agent">
                      <span className="dot dot-lime is-live" />
                      <span className="jside-agent-body">
                        <span className="clip">{pname(l.project)} · {l.name ?? l.title ?? "Сессия"}</span>
                        <span className="faint clip">{l.doing ?? "работает в десктопе / CLI"}</span>
                      </span>
                      <ArrowUpRight size={13} className="faint" />
                    </a>
                  </li>
                ) : null,
              )}
            </ul>
          )}
        </Reveal>

        {shownTasks.length + sheets.length > 0 && (
          <Reveal i={3} as="section" className="card jside-card">
            <div className="jside-head">
              <span className="card-title">
                <Hourglass size={14} className="amber" /> От тебя
              </span>
              <span className="jside-head-end">
                {waitingTasks.length > 0 && (
                  <a className="btn btn-sm" href={href.waiting()} data-tip-below data-tip-end data-tip="Отметить каждый пункт: сделано, ещё нужно или уже не актуально — и сказать словами">
                    <ListChecks size={13} /> Разобрать
                  </a>
                )}
                {waitingTasks.length + sheets.length > 0 && <span className="chip chip-amber">{waitingTasks.length + sheets.length}</span>}
              </span>
            </div>
            {sheets.length > 0 && (
              <ul className="jside-list">
                {sheets.map((r) => (
                  <li key={r.survey!.id} className="menu-host" {...menuProps("run", r)}>
                    {/* лист ведущего — в его разговоре: открытой вкладки — здесь же, другого — на его вкладке; лист исполнителя — на странице его запуска */}
                    <a
                      href={r.kind === "jarvis" ? leadHref(leadOf(r)) : href.run(r.id)}
                      className="jside-agent"
                      onClick={r.kind === "jarvis" && leadOf(r) === leadId ? (e) => openChatSheet(e, r.survey!.id) : undefined}
                    >
                      <ClipboardList size={14} className="amber" />
                      <span className="jside-agent-body">
                        <span className="clip">Опрос «{r.survey!.title}»</span>
                        <span className="faint clip">
                          {r.survey!.count} вопр. · {r.kind === "jarvis" ? leadName(leadOf(r), leads) : pname(r.projectId)}
                          {r.kind === "worker" && leadOf(r) !== SENIOR ? ` · ${leadName(leadOf(r), leads)}` : ""}
                        </span>
                      </span>
                      <ArrowUpRight size={13} className="faint" />
                    </a>
                    <MenuButton kind="run" subject={r} label={`Опрос «${r.survey!.title}»`} />
                  </li>
                ))}
              </ul>
            )}
            <ul className="pp-tasks">
              <AnimatePresence initial={false}>
                {shownTasks.slice(0, 5).map((t) => {
                  const away = sentLead(t, leads);
                  return (
                    <motion.li
                      key={t.text}
                      layout="position"
                      className={away ? "is-sent" : undefined}
                      initial={{ opacity: 0, height: 0 }}
                      animate={{ opacity: 1, height: "auto" }}
                      exit={{ opacity: 0, height: 0 }}
                      transition={{ duration: 0.2, ease }}
                    >
                      <button type="button" className="task-check" onClick={() => void completeTask(t.ref ?? t.text)} aria-label={`Закрыть: ${t.title}`} />
                      <span className="clip-2">
                        {t.title.replace(/^Владелец:\s*/i, "").replace(/`/g, "")}
                        {t.author && <span className="faint"> · от {t.author}</span>}
                        {away && (
                          <span className="lime">
                            {" "}
                            · <Send size={11} aria-hidden /> ушло {toWhom(away)}, ждёт разбора
                          </span>
                        )}
                      </span>
                    </motion.li>
                  );
                })}
              </AnimatePresence>
            </ul>
            {(shownTasks.length > 5 || savedCount > 0) && (
              <div className="jside-foot">
                <a className="faint link" href={href.waiting()}>
                  {shownTasks.length > 5 && `Ещё ${shownTasks.length - 5} — разобрать все`}
                  {shownTasks.length > 5 && savedCount > 0 && " · "}
                  {savedCount > 0 && `сохранено ${savedCount} — уйдут с сообщением`} <ArrowUpRight size={12} />
                </a>
              </div>
            )}
          </Reveal>
        )}

        <Reveal i={4}>
          {/* Все окна каждой подписки, а не самое занятое: тесным может оказаться любое */}
          <SubscriptionFuel limits={snap.limits} now={now} compact />
        </Reveal>
      </aside>
      )}
    </div>
  );
}
