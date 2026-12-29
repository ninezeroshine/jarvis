import { SessionTools } from "../ui/SessionTools.tsx";
// Разговор ведущего на любой странице: строка внизу и боковая панель с лентой. Пишут тому ведущему (Джарвису или помощнику),
// чей разговор был открыт последним; в панели имя в шапке — меню, оно меняет ведущего, не уходя со страницы.
import { AnimatePresence, motion } from "motion/react";
import { ArrowUp, Bot, CornerDownLeft, Cpu, Hourglass, ListChecks, MessageSquarePlus, Play, RotateCcw, Search, SlidersHorizontal, Sparkles, Sun, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { LeadView } from "../lib/types.ts";
import { heavyTalk } from "../lib/derive.ts";
import { useLeadPick } from "../lib/rolestart.ts";
import { ensureThread, interruptRun, loadThread, openNewSession, setUi, statusLabel, updateSettings, useModels, useThread, useUi } from "../lib/control.ts";
import { SENIOR, askLead, askShown, handoffLead, leadDot, leadDraft, leadStateText, markSeen, newLeadThread, setActiveLead, useActiveLead, useLead, useLeadName, useLeadRun } from "../lib/leads.ts";
import { readDraft, writeDraft } from "../lib/draft.ts";
import { overDrawer } from "../lib/layers.ts";
import { atDesk, touch } from "../lib/phone.ts";
import { useRoute } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { tok } from "../lib/format.ts";
import { passTo } from "../lib/attachments.ts";
import { PastCard, onlyPast } from "../ui/ReturnTalk.tsx";
import { RunThread } from "../ui/RunThread.tsx";
import { Composer, type ComposerHandle, type ComposerMessage } from "../ui/Composer.tsx";
import { SavedReviewRow } from "../ui/SavedReviewRow.tsx";
import { HandoffChip } from "../ui/HandoffChip.tsx";
import { AlarmChip } from "../ui/AlarmChip.tsx";
import { TurnChips } from "../ui/TurnChips.tsx";
import { sendTurn, useLeadTurn, type Turn } from "../lib/turn.ts";
import { JarvisPrefs } from "../ui/JarvisPrefs.tsx";
import { AUTONOMY_MENU, LeadModes, changeLeadFallbacks, useModelMenu } from "../ui/settings/jarvis.tsx";
import { FallbackMenu, fallbacksLabel } from "../ui/Fallbacks.tsx";
import { useJarvisSettings } from "../ui/settings/registry.tsx";
import { LeadSwitch } from "../ui/LeadList.tsx";
import { CloseLead, LeadRoute, useScrollMemory } from "../ui/LeadTools.tsx";
import { LoadError, SelectMenu, SwapText, ease, springIsland } from "../ui/primitives.tsx";
import { SnapshotWait } from "../ui/SnapshotWait.tsx";
import { useReplyTarget } from "../ui/ContextMenu.tsx";

interface Quick {
  id: string;
  icon: typeof Sun;
  label: string;
  hint: string;
  send?: string;
  fill?: string;
  run?: () => void;
}

/** Быстрые шаги ведущего; обход — только у Джарвиса: его ведёт старший. */
function useQuick(projectId: string | null, lead: string, name: string): Quick[] {
  return [
    ...(lead === SENIOR ? [{ id: "pass", icon: Sun, label: "Обход", hint: "сводка: кто ждёт, лимит, что зависло", send: "Обход" }] : []),
    { id: "stuck", icon: Hourglass, label: "Что зависло?", hint: "и что с этим делать", send: "Что зависло и что с этим делать? Предложи решения вариантами." },
    { id: "today", icon: ListChecks, label: "Что сделать сегодня?", hint: "2–3 варианта с рекомендацией", send: "Что мне сделать сегодня? Предложи 2–3 варианта через вопрос с вариантами, рекомендуемый первым." },
    { id: "delegate", icon: Bot, label: "Делегируй задачу…", hint: `${name} сам отправит агента и принесёт короткий итог`, fill: "Разберись в проекте " },
    { id: "find", icon: Search, label: "Найди обсуждение…", hint: "поиск по истории сессий", fill: "Найди обсуждение про " },
    { id: "new", icon: Play, label: "Новая сессия", hint: "запустить агента в проекте самому", run: () => openNewSession(projectId ?? undefined) },
  ];
}

/** Контекст текущей страницы: Джарвис получает его вместе с сообщением. */
function usePageContext(): { label: string; prefix: string; projectId: string | null } | null {
  const route = useRoute();
  const snap = useStore((s) => s.snap);
  return useMemo(() => {
    if (!snap) return null;
    if (route.name === "project") {
      const p = snap.projects.find((x) => x.id === route.id);
      return p ? { label: p.name, prefix: `[Я смотрю проект ${p.name}, страница #/p/${p.id}]`, projectId: p.id } : null;
    }
    if (route.name === "session") {
      const s = snap.sessions.find((x) => x.id === route.id);
      const p = s && snap.projects.find((x) => x.id === s.project);
      return s ? { label: s.title.slice(0, 28), prefix: `[Я смотрю сессию «${s.title}» (#/s/${s.id})${p ? ` в проекте ${p.name}` : ""}]`, projectId: p?.id ?? null } : null;
    }
    if (route.name === "run") {
      const r = snap.runs.find((x) => x.id === route.id);
      return r ? { label: r.title.slice(0, 28), prefix: `[Я смотрю запуск «${r.title}» (#/r/${r.id})]`, projectId: r.projectId } : null;
    }
    return null;
  }, [route, snap]);
}

/**
 * Новое нажатие Ctrl+J («к Джарвису»). Счётчик focusDock живёт дольше экрана, поэтому откликаемся на его изменение, а не на
 * значение: иначе строка забирала бы фокус при каждом появлении — после закрытия панели и перехода между страницами.
 */
function useFocusDock(run: () => void) {
  const n = useUi((s) => s.focusDock);
  const seen = useRef(n);
  useEffect(() => {
    if (seen.current === n) return;
    seen.current = n;
    run();
  }, [n]); // eslint-disable-line react-hooks/exhaustive-deps
}

// ---------- строка внизу ----------

export function JarvisDock() {
  const drawer = useUi((s) => s.drawer);
  const lead = useActiveLead();
  const view = useLead(lead);
  const name = useLeadName(lead);
  const senior = lead === SENIOR;
  const run = useLeadRun(lead);
  const coreDown = useStore((s) => !s.snap && !!s.error);
  const ctx = usePageContext();
  // Черновик строки — у каждого ведущего свой, как у полей разговора: переход на страницу без строки его не стирает
  const draftKey = `dock:${lead}`;
  const [draft, setDraft] = useState(() => ({ key: draftKey, text: readDraft(draftKey).text }));
  if (draft.key !== draftKey) setDraft({ key: draftKey, text: readDraft(draftKey).text });
  const text = draft.text;
  const setText = (next: string) => {
    writeDraft(draftKey, next);
    setDraft({ key: draftKey, text: next });
  };
  const [focused, setFocused] = useState(false);
  const [useCtx, setUseCtx] = useState(true);
  const [sel, setSel] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const quick = useQuick(ctx?.projectId ?? null, lead, name);

  // Ведущий работает — вместо поля здесь его состояние; писать ему можно в панели
  useFocusDock(() => {
    if (drawer) return;
    if (input.current) input.current.focus();
    else setUi({ drawer: true });
  });

  const slash = text.startsWith("/");
  const list = slash ? quick.filter((q) => q.label.toLowerCase().includes(text.slice(1).toLowerCase())) : !text ? quick : [];
  const working = run?.status === "working";

  /** Сообщение уходит, и открывается разговор: ответ — или текст, если ядро его не приняло, — будет там. */
  const send = (body: string) => {
    setText("");
    void askShown(lead, useCtx && ctx ? `${ctx.prefix}\n${body}` : body, false);
    input.current?.blur();
  };

  const pick = (q: Quick) => {
    if (q.run) {
      q.run();
      setText("");
    } else if (q.fill) {
      setText(q.fill);
      requestAnimationFrame(() => input.current?.focus());
    } else if (q.send) send(q.send);
  };

  const submit = () => {
    if (slash && list[sel]) return pick(list[sel]!);
    const t = text.trim();
    if (t) send(t);
  };

  return (
    <AnimatePresence>
      {!drawer && (
        <motion.div className="dock-wrap" initial={{ opacity: 0, y: 16, filter: "blur(6px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} exit={{ opacity: 0, y: 12, filter: "blur(4px)" }} transition={{ duration: 0.3, ease }}>
          <AnimatePresence>
            {focused && (list.length > 0 || run?.suggestion) && (
              <motion.div className="dock-pop" initial={{ opacity: 0, y: 8, scale: 0.98 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: 6, scale: 0.99 }} transition={{ duration: 0.2, ease }} onMouseDown={(e) => e.preventDefault()}>
                {run?.suggestion && !text && (
                  <button className="dock-suggest" onClick={() => setText(run.suggestion!)}>
                    <Sparkles size={14} />
                    <span className="clip">{run.suggestion}</span>
                    <span className="faint">подсказка: чем ответить</span>
                  </button>
                )}
                {list.map((q, i) => (
                  <button key={q.id} className={`dock-cmd ${slash && i === sel ? "is-sel" : ""}`} onMouseMove={() => setSel(i)} onClick={() => pick(q)}>
                    <q.icon size={15} strokeWidth={1.8} />
                    <span>{q.label}</span>
                    <span className="faint clip">{q.hint}</span>
                  </button>
                ))}
              </motion.div>
            )}
          </AnimatePresence>
          <div className={`dock ${focused ? "is-focused" : ""}`}>
            <button className="dock-mark" onClick={() => setUi({ drawer: true })} aria-label={senior ? "Открыть разговор с Джарвисом" : `Открыть разговор: ${name}`} data-tip={senior ? "Разговор с Джарвисом" : view ? `Разговор с помощником ${name}` : "Разговор с помощником"}>
              <span className={leadDot(view)} />
            </button>
            {working && !focused ? (
              <button className="dock-status" onClick={() => setUi({ drawer: true })}>
                <SwapText text={run ? statusLabel(run) : ""} />
              </button>
            ) : (
              <input
                ref={input}
                value={text}
                placeholder={
                  coreDown
                    ? "Ядро не отвечает — отправить пока некому"
                    : run?.pending
                      ? `${name} ждёт твоего решения — открой разговор`
                      : run?.survey
                        ? `${name} ждёт твоих ответов на опрос — открой разговор`
                        : senior
                          ? `Спроси Джарвиса или дай команду…${atDesk("  /  Ctrl J")}`
                          : view
                            ? `Сообщение помощнику ${name}…${atDesk("  /  Ctrl J")}`
                            : "Загружаю разговор помощника…"
                }
                onChange={(e) => {
                  setText(e.target.value);
                  setSel(0);
                }}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onPaste={(e) => {
                  // Строка остаётся текстовой: картинка из буфера открывает разговор и ложится в его поле ввода
                  const files = Array.from(e.clipboardData.files);
                  if (!files.length) return;
                  e.preventDefault();
                  passTo(leadDraft(lead, false), { files });
                  setUi({ drawer: true });
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") submit();
                  else if (e.key === "Escape") input.current?.blur();
                  else if (slash && e.key === "ArrowDown") (e.preventDefault(), setSel((s) => Math.min(list.length - 1, s + 1)));
                  else if (slash && e.key === "ArrowUp") (e.preventDefault(), setSel((s) => Math.max(0, s - 1)));
                }}
              />
            )}
            {ctx && (
              <button className={`dock-ctx ${useCtx ? "is-on" : ""}`} onClick={() => setUseCtx(!useCtx)} data-tip={useCtx ? "Контекст страницы уйдёт с сообщением — нажми, чтобы убрать" : "Добавить контекст страницы"}>
                {ctx.label}
              </button>
            )}
            <button className="dock-send" onClick={submit} disabled={!text.trim()} aria-label="Отправить">
              <ArrowUp size={16} />
            </button>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Полоска помощника в боковой панели: его модель и уровень мышления. Общие настройки — у Джарвиса. */
function HelperBar({ lead, turn }: { lead: LeadView; turn: Turn }) {
  const menu = useModelMenu(lead.model || "default", undefined, lead);
  const models = useModels();
  return (
    <div className="jarvis-bar">
      <div className="jbar-row">
        <SelectMenu value={lead.model || "default"} onChange={(v) => void menu.change(v)} options={menu.options} icon={<Cpu size={13} />} ariaLabel={`Модель помощника ${lead.name}`} width={284} footer={menu.footer} />
        <LeadModes model={lead.model || "default"} effort={lead.effort} lead={lead} turn={turn} />
        {lead.fallbacks && (
          <FallbackMenu
            models={models}
            chosen={lead.model || "default"}
            value={lead.fallbacks}
            forLead
            ariaLabel={`Резервы помощника ${lead.name}`}
            align="right"
            onSave={(next) => changeLeadFallbacks(next, fallbacksLabel(models, next), undefined, lead)}
          />
        )}
      </div>
      <LeadRoute lead={lead} className="is-compact" />
    </div>
  );
}

/** Полоска управления Джарвисом в боковой панели: модель, автономность и раскрывающиеся настройки. */
function JarvisBar({ expanded, turn }: { expanded: boolean; turn: Turn }) {
  const { settings: s, setLocal } = useJarvisSettings();
  const lead = useLead(SENIOR);
  const pick = useLeadPick(lead, true, s);
  const menu = useModelMenu(pick.model, setLocal);
  const models = useModels();

  if (!s) return null;
  return (
    <div className="jarvis-bar">
      <div className="jbar-row">
        <SelectMenu value={pick.model} onChange={(v) => void menu.change(v)} options={menu.options} icon={<Cpu size={13} />} ariaLabel="Модель Джарвиса" width={284} footer={menu.footer} />
        <LeadModes model={pick.model} effort={pick.effort} turn={turn} onSaved={setLocal} />
        <SelectMenu
          value={s.autonomy}
          onChange={(v) => void updateSettings({ autonomy: v }).then((r) => r && setLocal(r))}
          options={AUTONOMY_MENU}
          ariaLabel="Автономность Джарвиса"
          align="right"
          width={296}
        />
        {pick.fallbacks && (
          <FallbackMenu
            models={models}
            chosen={pick.model}
            value={pick.fallbacks}
            forLead
            ariaLabel="Резервы Джарвиса"
            align="right"
            onSave={(next) => changeLeadFallbacks(next, fallbacksLabel(models, next), setLocal)}
          />
        )}
      </div>
      <LeadRoute lead={lead} className="is-compact" />
      <JarvisPrefs open={expanded} settings={s} onSaved={setLocal} compact />
    </div>
  );
}

// ---------- боковая панель ----------

/** dock — на странице есть нижняя строка: она и откликается на Ctrl+J, пока панель закрыта. Без строки открывается панель. */
export function JarvisDrawer({ dock }: { dock: boolean }) {
  const open = useUi((s) => s.drawer);
  const focusDock = useUi((s) => s.focusDock);
  const leadId = useActiveLead();
  const lead = useLead(leadId);
  const name = useLeadName(leadId);
  const senior = leadId === SENIOR;
  const run = useLeadRun(leadId);
  const thread = useThread(run?.id ?? null);
  const ctx = usePageContext();
  const quick = useQuick(ctx?.projectId ?? null, leadId, name);
  const [empty, setEmpty] = useState(true);
  const [prefsOpen, setPrefsOpen] = useState(false);
  const composer = useRef<ComposerHandle>(null);
  const body = useRef<HTMLDivElement>(null);
  const working = run?.status === "working";
  const hasSnap = useStore((s) => !!s.snap);
  const coreDown = useStore((s) => !s.snap && !!s.error);
  const heavyCtx = useStore((s) => heavyTalk(run?.ctx, s.snap));
  const past = onlyPast(thread?.items);
  const loadingThread = !!lead?.runId && (!run || (!thread?.loaded && !thread?.error));

  useEffect(() => {
    if (run) ensureThread(run.id);
  }, [run?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (open) requestAnimationFrame(() => composer.current?.focus());
  }, [open, focusDock, leadId]);
  useFocusDock(() => void (!open && !dock && setUi({ drawer: true })));
  // Открытая панель — тоже «открытая вкладка»: ответы ведущего в ней прочитаны
  useEffect(() => {
    if (open && lead) markSeen(lead.id, Math.max(Date.now(), lead.turnEndedAt ?? 0));
  }, [open, lead?.id, lead?.turnEndedAt]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    setPrefsOpen(false);
    setEmpty(true);
  }, [leadId]);
  useScrollMemory(`drawer:${leadId}`, body, open && !!run && !!thread?.loaded && thread.items.length > 0);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !overDrawer() && setUi({ drawer: false });
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);
  const pick = useLeadPick(lead, senior);
  const turn = useLeadTurn(leadId,pick.model, pick.effort, () => composer.current?.focus());
  /** Сообщение из поля ввода панели: контекст страницы здесь не добавляется. Отказ ядра — поле вернёт текст и вложения. */
  const submit = async (m: ComposerMessage) => (await sendTurn(leadId, turn, (t) => askLead(leadId, m.text, m.attachments, t, m.sendId))) !== null;
  useReplyTarget(open ? run?.id : null, {
    put: (t) => composer.current?.append(t),
    // «Объясни проще» с плашки: отказ ядра — текст дописывается в поле, набранное остаётся
    send: async (t) => {
      if (!(await submit({ text: t, attachments: [] }))) composer.current?.append(t);
    },
  });
  /** Готовая фраза быстрого шага уходит сразу; при отказе ядра оказывается в поле. */
  const sendNow = async (text: string) => {
    if (!(await submit({ text, attachments: [] }))) composer.current?.setText(text);
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.aside
          className="drawer"
          initial={{ opacity: 0, x: 28, filter: "blur(8px)" }}
          animate={{ opacity: 1, x: 0, filter: "blur(0px)" }}
          exit={{ opacity: 0, x: 24, filter: "blur(6px)" }}
          transition={springIsland}
          aria-label={senior ? "Разговор с Джарвисом" : lead ? `Разговор с помощником ${name}` : "Разговор с помощником"}
        >
          <header className="drawer-head">
            <span className={leadDot(lead)} />
            <div className="drawer-title">
              <LeadSwitch current={leadId} name={name} onPick={setActiveLead} />
              <SwapText className="faint" text={coreDown ? "ядро не отвечает" : leadStateText(lead, run, run ? "готов" : "новый разговор", loadingThread || !hasSnap)} />
            </div>
            {run?.ctx ? (
              <button
                className={`chip ${heavyCtx ? "chip-amber" : ""}`}
                onClick={() => !working && void handoffLead(leadId)}
                disabled={working}
                data-tip-below
                data-tip-end
                data-tip={heavyCtx ? "Контекст подрос — нажми для пересменки (сохранит память в файлы и очистит контекст)" : "Контекст разговора — нажми для тихой пересменки"}
              >
                <RotateCcw size={11} />
                {tok(run.ctx)}
              </button>
            ) : null}
            {senior && (
              <button
                className={`btn btn-ghost btn-icon ${prefsOpen ? "is-active" : ""}`}
                onClick={() => setPrefsOpen(!prefsOpen)}
                aria-expanded={prefsOpen}
                aria-label="Настройки Джарвиса"
                data-tip-below
                data-tip-end
                data-tip="Мышление, разведка, старшая модель, обход; остальное — «Все настройки»"
              >
                <SlidersHorizontal />
              </button>
            )}
            <button className="btn btn-ghost btn-icon" onClick={() => void newLeadThread(leadId)} aria-label="Новый разговор" data-tip-below data-tip-end data-tip="Новый разговор с нуля (память в файлах сохранится)">
              <MessageSquarePlus />
            </button>
            {lead && !lead.senior && <CloseLead lead={lead} />}
            <button className="btn btn-ghost btn-icon" onClick={() => setUi({ drawer: false })} aria-label="Закрыть">
              <X />
            </button>
          </header>
          {senior ? <JarvisBar expanded={prefsOpen} turn={turn} /> : lead && <HelperBar lead={lead} turn={turn} />}
          <div key={leadId} ref={body} className="drawer-body" data-scroll>
            {run && thread && thread.items.length > 0 && !past ? (
              <RunThread runId={run.id} items={thread.items} compact working={working} doing={run.doing} quiet onReuse={(t) => composer.current?.setText(t)} />
            ) : run && thread?.error ? (
              <LoadError title="Разговор не загрузился" error={thread.error} onRetry={() => void loadThread(run.id)} />
            ) : loadingThread || !hasSnap ? (
              <SnapshotWait title="Разговор не загрузился">
                <div className="lead-loading faint" role="status">
                  Загружаю разговор…
                </div>
              </SnapshotWait>
            ) : (
              <div className="drawer-empty">
                {run && past && <PastCard runId={run.id} it={past} />}
                <div className="drawer-hello">
                  <span className="drawer-orb" />
                  <p>
                    {senior
                      ? "Я держу в голове общую картину твоих проектов. Выгружай задачи и мысли — сам отправлю агентов в нужные проекты и вернусь с коротким итогом."
                      : `${name} — помощник со своей моделью и своими исполнителями. Выгружай задачи — отправит агентов и вернётся с коротким итогом; Джарвиса это не дёргает.`}
                  </p>
                </div>
                <div className="drawer-quick">
                  {quick.map((q) => (
                    <button key={q.id} className="drawer-q" onClick={() => (q.send ? void sendNow(q.send) : q.fill ? composer.current?.setText(q.fill) : q.run?.())}>
                      <q.icon size={16} strokeWidth={1.8} />
                      <span>{q.label}</span>
                      <span className="faint">{q.hint}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
          <footer className="drawer-foot">
            {run?.suggestion && empty && !working && (
              <button className="drawer-suggest" onClick={() => composer.current?.setText(run.suggestion!)}>
                <Sparkles size={13} /> <span className="clip">{run.suggestion}</span>
              </button>
            )}
            <SavedReviewRow leadId={leadId} />
            <HandoffChip leadId={leadId} />
          {run && <SessionTools key={run.id} run={run} section="lead" />}
            <AlarmChip leadId={leadId} />
            <TurnChips turn={turn} />
            <Composer
              key={leadId}
              ref={composer}
              draftKey={leadDraft(leadId, false)}
              history={open ? thread?.items : undefined}
              onReturned={turn.restore}
              maxHeight={180}
              dropZone=".drawer"
              placeholder={working ? "Можно писать — сообщение уйдёт следующим" : senior ? "Сообщение Джарвису…" : lead ? `Сообщение помощнику ${name}…` : "Сообщение помощнику…"}
              hint={
                touch() ? undefined : (
                  <>
                    <CornerDownLeft size={11} /> отправить · Shift+Enter — новая строка · Ctrl+V — скриншот · Esc — закрыть
                  </>
                )
              }
              working={working}
              onStop={() => run && void interruptRun(run.id)}
              onSubmit={submit}
              onState={(s) => setEmpty(s.empty)}
            />
          </footer>
        </motion.aside>
      )}
    </AnimatePresence>
  );
}
