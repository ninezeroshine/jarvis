// Лента запуска: сборка записей, прокрутка и карточки ведущего. Общая для разговора с Джарвисом и для рабочих сессий.
// Части лежат в ui/feed/: реплики — Messages.tsx, шаги и субагенты — Steps.tsx, вопрос, разрешение и план — Decisions.tsx.
import { AnimatePresence, motion } from "motion/react";
import { ArrowDown, ArrowRight, ArrowUpRight, Bot, Check, ChevronDown, ClipboardList, Cpu, Loader2, Mail, Play, ShieldCheck, Sparkles, Undo2, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Mode, RunItem, WorkerRole } from "../lib/types.ts";
import { answerProposal, BROWSER_NOTE, confirmDelivery, ensureThread, loadThread, modelBadge, openFocusPicker, openNewSession, pickAction, queuedWords, resumeCut, runModelLabel, startAnyway, useModeOptions, useModels, useThread } from "../lib/control.ts";
import { LongFields, useBudget } from "./LongJob.tsx";
import { deliveryLabels, labels } from "../../../core/work-types.ts";
import { ACCESS } from "../../../core/access.ts";
import { handoffLead, readLetterNow } from "../lib/leads.ts";
import { PastCard, ReturnTalk } from "./ReturnTalk.tsx";
import { SENIOR, leadOf } from "../lib/derive.ts";
import { useStore } from "../lib/store.ts";
import { Feed, FileScope, scopeOf, talkedAbout } from "../lib/files.ts";
import { hhmm, modelName, tok } from "../lib/format.ts";
import { levelFits, longLevel } from "../lib/modes.ts";
import { useFastStart } from "../lib/turn.ts";
import { go } from "../lib/router.ts";
import { Markdown } from "./Markdown.tsx";
import { CardShell, Closed, SoftStopChip } from "./cards.tsx";
import { DraftCard } from "./DraftCard.tsx";
import { isAgentStep } from "./AgentBlock.tsx";
import { WorkflowBlock, isFlowStep } from "./WorkflowBlock.tsx";
import { FeedTop } from "./PlanPin.tsx";
import { LiveThought } from "./Thought.tsx";
import { useFeedLevel } from "../lib/feed.ts";
import { SurveySheet } from "./SurveySheet.tsx";
import { SpecBody, SpecCard } from "./SpecCard.tsx";
import { ModeMenu } from "./ModeMenu.tsx";
import { ULTRA, UltraSwitch, UltraTag, useUltraFits } from "./UltraCode.tsx";
import { SelectMenu, SwapText, ease } from "./primitives.tsx";
import { MenuButton, menuProps } from "./ContextMenu.tsx";
import { TextReply, UserMessage } from "./feed/Messages.tsx";
import { Steps, Subagent, type StepItem } from "./feed/Steps.tsx";
import { AskCard, PermissionCard, PlanCard, useSend } from "./feed/Decisions.tsx";
import { FileCards } from "./feed/Files.tsx";
import { openInFeed } from "./feed/gallery.ts";

/** quiet — разговор с Джарвисом: строка «ход за N с · контекст» скрыта, контекст и так виден в шапке разговора. */
export function RunThread({
  runId, items, compact, working, doing, quiet, onReuse, focusStep,
}: {
  runId: string; items: RunItem[]; compact?: boolean; working?: boolean; doing?: string | null; quiet?: boolean;
  /** Вернуть текст последней реплики владельца в поле ввода. */ onReuse?: (text: string) => void;
  /** Шаг из ссылки (#/r/<id>?at=<шаг>): прокрутить к нему, подсветить и поставить на него фокус. */ focusStep?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const level = useFeedLevel();
  const stick = useRef(true);
  const [scrolledUp, setScrolledUp] = useState(false);
  const scroller = () => box.current?.closest<HTMLElement>("[data-scroll]") ?? null;
  // Открытый лист опроса длинный и читается сверху вниз: «Вниз» легла бы на его кнопки, а внизу у листа своя липкая строка.
  // Пока лист открыт, признак «прокручено вверх» не ставится вовсе: иначе после закрытия листа кнопка вспыхнула бы на кадр
  // и осталась висеть (выход анимации не доигрывает, когда кнопку снимают в том же кадре, в котором поставили).
  const sheetOpen = items.some((x) => x.k === "survey" && x.state === "open");
  const sheetRef = useRef(sheetOpen);
  sheetRef.current = sheetOpen;

  // Прилипаем к низу, пока человек сам не прокрутил вверх; при прокрутке вверх показываем кнопку «↓».
  // Слушает с самой первой раскладки: место в ленте экран возвращает сразу за ней (useScrollMemory в LeadTools.tsx)
  const recheck = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    const s = scroller();
    if (!s) return;
    let height = s.clientHeight;
    const onScroll = () => {
      // Окно сжалось (на телефоне — клавиатурой), а событие прокрутки пришло раньше подгонки ниже: это не человек ушёл вверх
      if (stick.current && s.clientHeight !== height) return;
      const gap = s.scrollHeight - s.scrollTop - s.clientHeight;
      stick.current = gap < 80;
      setScrolledUp(gap > 180 && !sheetRef.current);
    };
    recheck.current = onScroll;
    s.addEventListener("scroll", onScroll, { passive: true });
    // Окно ленты стало ниже (раскрылась строка острова, выросло поле ввода): событий прокрутки нет, а последняя реплика
    // ушла бы за край
    const sizes = new ResizeObserver(() => {
      height = s.clientHeight;
      if (stick.current) s.scrollTop = s.scrollHeight;
    });
    sizes.observe(s);
    return () => {
      s.removeEventListener("scroll", onScroll);
      sizes.disconnect();
    };
  }, []);
  useLayoutEffect(() => {
    const s = scroller();
    if (!s) return;
    if (stick.current) s.scrollTop = s.scrollHeight;
    if (sheetOpen) setScrolledUp(false);
    // Лента стала короче (лист свернулся в строку): соседи доезжают анимацией layout, и пока они едут, их сдвиг раздувает
    // высоту прокрутки — событие в этот момент оставило бы «Вниз» висеть. Перепроверка после конца анимации (0,32 с).
    const t = setTimeout(() => recheck.current(), 400);
    return () => clearTimeout(t);
  }, [items, working, level]); // eslint-disable-line react-hooks/exhaustive-deps

  // Переход к шагу: один раз на каждый шаг из ссылки, когда его строка появилась в ленте; прилипание к низу снимается,
  // иначе следующий шаг работающего агента утащил бы ленту вниз
  const jumped = useRef<string | null>(null);
  useEffect(() => {
    if (!focusStep || jumped.current === focusStep) return;
    const el = box.current?.querySelector<HTMLElement>(`[data-step="${CSS.escape(focusStep)}"]`);
    if (!el) return;
    jumped.current = focusStep;
    stick.current = false;
    requestAnimationFrame(() => {
      el.scrollIntoView({ block: "center" });
      el.querySelector<HTMLElement>(".step-toggle, button.th-step")?.focus({ preventScroll: true });
    });
  }, [focusStep, items]);

  const jumpBottom = () => {
    const s = scroller();
    if (!s) return;
    stick.current = true;
    setScrolledUp(false);
    s.scrollTo({ top: s.scrollHeight, behavior: "smooth" });
  };

  // Обработчик экрана на каждом рендере новый: наружу отдаётся постоянная ссылка, иначе memo последней реплики не сработал бы
  const reuseRef = useRef(onReuse);
  reuseRef.current = onReuse;
  const reuse = useCallback((text: string) => reuseRef.current?.(text), []);

  // Соседи доезжают анимацией, когда запись появилась, сменилась или свернулась. Ответ, который дописывается внизу, никого
  // не двигает, а без этого признака Motion на каждый его кусок мерил бы все записи ленты
  const seen = useRef(items);
  const shift = useRef(0);
  if (seen.current !== items) {
    if (!onlyTailGrew(seen.current, items)) shift.current++;
    seen.current = items;
  }

  // Шаги субагента — внутри его блока. Вызова, который его запустил, в ленте уже нет — шаг остаётся обычной строкой
  const agents = new Map<string, StepItem[]>(items.filter(isAgentStep).map((x) => [x.id, []]));
  const parents = new Map(items.flatMap((x) => (x.k === "tool" && x.parent ? [[x.id, x.parent]] : [])));
  // Подряд идущие инструменты и мысли между ними собираются в одну группу «шагов».
  const groups: (RunItem | StepItem[])[] = [];
  const todos = items.find((x) => x.k === "todos");
  for (const it of items) {
    if (it.k === "todos" || (it.k === "think" && level === "plain")) continue;
    // журнал автоодобрений живёт на странице запуска, команда и так видна в шагах; пропущенное уровнем допуска (Авто,
    // Турбо) — подписью своего шага: без карточки прошло то, о чём на Обычном спросили бы владельца
    if (it.k === "auto" && !it.by) continue;
    const parent = it.k === "tool" ? it.parent : it.k === "auto" && it.step ? parents.get(it.step) : undefined;
    const inside = parent ? agents.get(parent) : undefined;
    if (inside) {
      inside.push(it as StepItem);
      continue;
    }
    if (isAgentStep(it) || isFlowStep(it) || (it.k === "think" && it.streaming)) {
      groups.push(it);
      continue;
    }
    if (quiet && it.k === "result") continue;
    // копии мини-ТЗ и листов, перенесённые пересменкой, называет её карточка: второй раз в ленте они не нужны
    if ((it.k === "spec" || it.k === "survey") && it.carried) continue;
    const last = groups.at(-1);
    const step = it.k === "tool" || it.k === "think" || it.k === "auto";
    if (step && Array.isArray(last)) last.push(it);
    else groups.push(step ? [it] : it);
  }

  const lastItem = items.at(-1);
  const lastUserId = onReuse ? items.findLast((x) => x.k === "user" && !x.longService)?.id : undefined;
  // Живая мысль сама показывает, что агент думает; строка «чем занят» рядом с ней — только когда есть что добавить
  const showThinking = !!working && !(lastItem?.k === "text" && lastItem.streaming) && !(lastItem?.k === "think" && lastItem.streaming && level !== "plain" && !doing);
  // Приложенные файлы меняются редко, а лента — на каждый кусок ответа: тексты перерисовываются, только когда сменился список
  const cards = items.flatMap((x) => (x.k === "files" || x.k === "report" ? (x.files ?? []).map((f) => f.path) : [])).join("\n");
  const feed = useMemo((): Feed => ({ paths: new Set(cards.split("\n")), compact, open: (s, o) => openInFeed(seen.current, runId, s, o?.item, o?.among) }), [cards, compact, runId]);
  const about = talkedAbout(items);
  // Кнопки стоят под ответом, которым кончился ход: у реплик между шагами они только шумели бы
  const finals = new Set<string>();
  let said = "";
  for (const it of items) {
    if (it.k === "text") said = it.id;
    else if (it.k === "user" || it.k === "result") finals.add(said);
  }
  if (!working) finals.add(said);

  return (
    // Пути к файлам в тексте ленты считаются от папки этого запуска
    <FileScope value={scopeOf({ runId })}>
    <Feed value={feed}>
    {/* data-sel-*: выделение в сообщениях ленты даёт плашку действий (ui/SelectionBar.tsx), действия идут в разговор runId */}
    <div className={`thread ${compact ? "is-compact" : ""}`} ref={box} data-sel-scope="" data-sel-run={runId}>
      <FeedTop todos={todos?.k === "todos" ? todos : undefined} compact={compact} />
      <AnimatePresence initial={false}>
        {groups.map((g) => {
          // Живая мысль и группа, которую она потом открывает, — одно место ленты: появление второй раз не играет
          const key = Array.isArray(g) || g.k === "think" ? `steps-${(Array.isArray(g) ? g[0]! : g).id}` : g.id;
          return (
            <motion.div key={key} layout="position" layoutDependency={shift.current} initial={{ opacity: 0, y: 8, filter: "blur(4px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} transition={{ duration: 0.32, ease }}>
              {Array.isArray(g) ? <Steps runId={runId} items={g} target={focusStep} level={level} /> : g.k === "think" ? <LiveThought it={g} full={level === "full"} /> : isAgentStep(g) ? <Subagent runId={runId} it={g} inside={agents} target={focusStep} level={level} /> : isFlowStep(g) ? <WorkflowBlock runId={runId} it={g} /> : <Item runId={runId} it={g} via={about.get(g.id)} final={finals.has(g.id)} onReuse={g.id === lastUserId ? reuse : undefined} />}
            </motion.div>
          );
        })}
        {showThinking && (
          <motion.div key="thinking-pulse" className="th-thinking" initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} transition={{ duration: 0.22, ease }}>
            <span className="th-dots" aria-hidden>
              <i />
              <i />
              <i />
            </span>
            <SwapText className="faint" text={doing || "думает…"} />
          </motion.div>
        )}
      </AnimatePresence>
      <AnimatePresence>
        {scrolledUp && !sheetOpen && (
          <motion.button
            type="button"
            className="th-jump"
            onClick={jumpBottom}
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.18, ease }}
          >
            <ArrowDown size={14} aria-hidden /> К последнему сообщению
          </motion.button>
        )}
      </AnimatePresence>
    </div>
    </Feed>
    </FileScope>
  );
}

/** Между двумя снимками ленты изменился только последний ответ или последняя мысль: пришёл следующий кусок. */
const onlyTailGrew = (a: RunItem[], b: RunItem[]) => a.length === b.length && (b.at(-1)?.k === "text" || b.at(-1)?.k === "think") && a.at(-1)?.id === b.at(-1)!.id && a.every((x, i) => x === b[i] || i === b.length - 1);

/**
 * memo: запись ленты не меняется, а заменяется — кусок ответа перерисовывает свою запись, а не все шестьсот.
 * via — исполнитель, о котором говорит этот ответ ведущего; final — ответ, которым кончился ход.
 */
const Item = memo(function Item({ runId, it, via, final, onReuse }: { runId: string; it: RunItem; via?: string; final: boolean; onReuse?: (text: string) => void }) {
  switch (it.k) {
    case "user":
      if (it.longService) return <details className="th-note tone-plain">
        <summary>{it.longService === "continue" ? "Jarvis продолжил работу" : "Служебное сообщение Jarvis"}</summary>
        <div>{it.text}</div>
      </details>;
      return <UserMessage runId={runId} it={it} onReuse={onReuse} />;
    case "text":
      return (
        <FileScope value={scopeOf({ runId, via })}>
          <TextReply runId={runId} it={it} final={final} />
        </FileScope>
      );
    case "files":
      return <FileCards files={it.files} runId={runId} item={it.id} />;
    case "ask":
      return <AskCard runId={runId} it={it} />;
    case "permission":
      return <PermissionCard runId={runId} it={it} />;
    case "plan":
      return <PlanCard runId={runId} it={it} />;
    case "proposal":
      return <ProposalCard runId={runId} it={it} />;
    case "draft":
      return <DraftCard it={it} />;
    case "delegation":
      return <DelegationCard it={it} />;
    case "actions":
      return <ActionsCard runId={runId} it={it} />;
    case "survey":
      return <SurveySheet it={it} runId={runId} />;
    case "spec":
      return <SpecCard it={it} />;
    case "letter":
      return <LetterCard it={it} />;
    case "handoff":
      return <HandoffCard runId={runId} it={it} />;
    case "past":
      return <PastCard runId={runId} it={it} />;
    case "report":
      return <ReportCard runId={runId} it={it} />;
    case "resume":
      return <ResumeCard it={it} />;
    case "note":
      return <div className={`th-note tone-${it.tone}`}>{noteText(it.text)}</div>;
    case "result":
      return (
        <div className="th-result">
          <span>
            ход за {Math.max(1, Math.round(it.ms / 1000))} с{it.ctx ? ` · контекст ${tok(it.ctx)}` : ""}
          </span>
        </div>
      );
    default:
      return null;
  }
});

// ---------- карточки ведущего ----------

function ProposalCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "proposal" }> }) {
  const models = useModels();
  const [model, setModel] = useState(it.model);
  const [mode, setMode] = useState<Mode>(it.mode);
  const modes = useModeOptions(model);
  const [effort, setEffort] = useState(it.effort ?? "");
  const budget = useBudget();
  const { busy, send } = useSend();
  const open = it.state === "open";
  const place = it.role ?? "work";
  const isLong = longLevel(models.find(m => m.value === model), effort);
  const speed = useFastStart(model, place, it.speed === "fast");
  // Режим с карточки владелец может снять; модель без него — запуск пойдёт без него
  const [ultra, setUltra] = useState(!!it.modes?.includes(ULTRA));
  const fits = useUltraFits(model, place);
  // Сменили модель, а у неё такого уровня нет — уровень возвращается к «по умолчанию»
  const pickModel = (v: string) => {
    setModel(v);
    if (effort && !levelFits(models.find((m) => m.value === v), place, effort)) setEffort("");
  };
  return (
    <CardShell
      tone={open ? "lime" : "plain"}
      state={it.state}
      icon={<Play size={15} />}
      title={it.title}
      meta={
        <>
          <span className="chip">{it.project}</span>
          {(it.role === "inspect" || it.role === "review") && <span className="chip">{ROLE_LABEL[it.role]}</span>}
          {it.browser && (
            <span className="chip chip-amber" data-tip-below data-tip-end data-tip={BROWSER_NOTE}>
              с браузером
            </span>
          )}
        </>
      }
    >
      {it.spec && (
        <div className="spec-embed">
          <span className="spec-h">Мини-ТЗ «{it.spec.title}» — исполнитель получит его и твои ответы перед задачей</span>
          <SpecBody it={it.spec} />
        </div>
      )}
      <p className="dcard-task">{it.task}</p>
      {it.requested && it.selected && it.requested !== it.selected && (
        <p className="dcard-why">Запрошено {it.requested} · {it.state === "started" ? "запущено" : "предложено"} {it.selected}</p>
      )}
      {open && it.offer && <p className="dcard-why">Доступ «{ACCESS[it.offer.access].label}»</p>}
      {it.why && <p className="dcard-why">{it.why}</p>}
      {open && speed.on && <p className="dcard-why">Первый ход — «Быстро»: {speed.fast.fast?.price ?? "расход выше обычного"}</p>}
      {open && it.offer?.guard && !it.why.includes(it.offer.guard) && <p className="dcard-why">{it.offer.guard}</p>}
      {open ? (
        <>
          <div className="dcard-pickers">
            <SelectMenu
              value={model}
              onChange={pickModel}
              icon={<Cpu size={13} />}
              ariaLabel="Модель"
              // Модели карточки нет в списке (старое имя, выключенная программа) — она первой строкой своим названием:
              // карточка показывает то, что реально запустится
              options={[
                ...(models.some((m) => m.value === model) ? [] : [{ value: model, label: modelName(model), hint: "модель с карточки" }]),
                ...models.map((m) => ({ value: m.value, label: m.label, hint: m.hint, badge: modelBadge(m) })),
              ]}
            />
            <ModeMenu long={place === "work" && mode !== "plan"} model={model} place={place} value={effort} turn={isLong ? undefined : speed.fast} onChange={setEffort} ariaLabel="Уровень мышления" />
            {isLong && <LongFields {...budget} />}
            <SelectMenu
              value={mode}
              onChange={(v) => setMode(v as Mode)}
              icon={<ShieldCheck size={13} />}
              ariaLabel="Режим"
              options={modes}
            />
          </div>
          {it.modes?.includes(ULTRA) && (
            <div className="dcard-switch">
              <UltraSwitch model={model} place={place} on={ultra} onChange={setUltra} />
            </div>
          )}
          <div className="dcard-actions">
            <button
              className="btn btn-primary"
              disabled={!!busy}
              onClick={() =>
                send("start", async () => {
                  const r = await answerProposal(runId, it.id, true, { model, mode, effort, long: isLong ? budget.budget : undefined, fast: !isLong && speed.on, ...(it.modes ? { modes: ultra && fits ? [ULTRA] : [] } : {}) });
                  if (r?.runId) go(`#/r/${r.runId}`);
                  return r;
                })
              }
            >
              {busy === "start" ? <Loader2 className="spin" /> : <Play />} Запустить
            </button>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => send("decline", () => answerProposal(runId, it.id, false))}>
              {busy === "decline" && <Loader2 className="spin" />} Не надо
            </button>
          </div>
        </>
      ) : it.state === "started" && it.runId ? (
        <a className="dcard-closed tone-lime link" href={`#/r/${it.runId}`}>
          <Check size={13} /> Запущено · {modelName(it.selected ?? it.model)}
          {it.effort ? ` · мышление ${it.effort}` : ""} — открыть <ArrowUpRight size={13} />
        </a>
      ) : it.state === "expired" ? (
        <Closed text="Истекла: помощник закрыт" />
      ) : (
        <Closed text="Отклонено" />
      )}
    </CardShell>
  );
}

const ROLE_LABEL = { inspect: "разведка", plan: "план", work: "работа", review: "приёмка" } as const satisfies Record<WorkerRole, string>;

/**
 * Запуск с правками ждёт исполнителя другого ведущего в своём проекте (blockedBy в снимке): причина, ссылка на тот запуск
 * и «Запустить всё равно» — действие владельца: запуск стартует сразу, если лимит его подписки не исчерпан. Так же — запуск,
 * который ждёт свободной памяти машины (memWait, причина — queuedWhy). plan — утверждённый план того же запуска ждёт
 * свободной папки (статус waiting): «Запустить всё равно» сразу начинает правки рядом с чужими, ядро пишет это в журнал.
 * Плашка уходит со снимком ядра.
 */
export function HoldBar({ runId, held, mem, plan, guard }: { runId: string; held?: { runId: string; text: string }; mem?: string; plan?: boolean; guard?: string }) {
  const [busy, setBusy] = useState(false);
  // Ссылку #/r/… из текста для модели панель показывает отдельной ссылкой
  const words = (held?.text ?? mem ?? "").replace(/^ждёт: /, plan ? "Правки по утверждённому плану ждут: " : "Ждёт: ").replace(/#\/r\/[\w-]+ /, "").replace(/: ядро запустит его само.*$/, "");
  return (
    <div className="run-orphan" role="status">
      {held ? (
        <span>
          {words}.{" "}
          <a className="link" href={`#/r/${held.runId}`}>
            Открыть тот запуск
          </a>
          {plan ? ". Начнутся сами, когда тот закончит или остановится; «Запустить всё равно» — два агента правят одну папку." : ". Стартует сам, когда тот закончит или остановится."}
        </span>
      ) : (
        <span>{words}{guard ? "" : ". Ядро повторит проверку автоматически."}</span>
      )}
      <button
        className="btn btn-sm"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          await startAnyway(runId, guard, held ? "writer/" + held.runId : mem);
          setBusy(false);
        }}
      >
        {busy && <Loader2 className="spin" />} {guard ? "Подтвердить этот ход" : "Запустить всё равно"}
      </button>
    </div>
  );
}

function DelegationCard({ it }: { it: Extract<RunItem, { k: "delegation" }> }) {
  const [expanded, setExpanded] = useState(false);
  const liveRun = useStore((s) => s.snap?.runs.find((r) => r.id === it.runId));
  const workerThread = useThread(it.runId);
  const models = useModels();
  // Лист опроса ход не держит: исполнитель стоит, но ждёт ответов — для карточки это то же «ждёт», что и карточка решения
  const sheet = liveRun?.survey ?? null;
  const effectiveState = liveRun?.pending || sheet ? "waiting" : it.state;
  const running = effectiveState === "running";
  const waiting = effectiveState === "waiting";
  const queued = effectiveState === "queued";
  const done = effectiveState === "done";
  const outcome = done ? liveRun?.outcome ?? it.outcome : undefined;
  const accepted = outcome?.state === "verified" || outcome?.state === "manual";
  const needsWork = outcome?.state === "failed";
  const err = effectiveState === "error";
  const tone = waiting || (done && !accepted) ? "amber" : running ? "lime" : "plain";

  // Подгружаем ленту воркера, пока он активен или ждёт решения, чтобы показать карточки разрешений прямо здесь.
  useEffect(() => {
    if (running || waiting || (liveRun?.pending ?? 0) > 0) ensureThread(it.runId);
  }, [it.runId, running, waiting, liveRun?.pending]);

  const openDecisions = (workerThread?.items ?? []).filter(
    (x): x is Extract<RunItem, { k: "permission" | "ask" | "plan" }> =>
      (x.k === "permission" || x.k === "ask" || x.k === "plan") && x.state === "open",
  );
  const statusText = running
    ? (liveRun?.doing ?? "работает")
    : waiting
      ? liveRun?.pending || !sheet
        ? "ждёт твоего решения"
        : "ждёт твоих ответов на опрос"
      : queued
        ? liveRun
          ? queuedWords(liveRun)
          : "ждёт старта"
        : done
          ? outcome ? labels[outcome.state] : "Ход завершён · итог не проверен"
          : err
            ? "ошибка"
            : "остановлен";

  return (
    <div className={`dcard dcard-del tone-${tone} ${done || effectiveState === "stopped" ? "is-closed" : ""}`} {...(liveRun ? menuProps("run", liveRun) : {})}>
      <div className="dcard-head">
        <span className="dcard-icon">
          {running ? <Loader2 size={14} className="spin" /> : accepted ? <Check size={14} /> : err || needsWork ? <X size={14} /> : <Bot size={14} />}
        </span>
        <span className="dcard-title clip">{it.title}</span>
        <span className="dcard-meta">
          <span className="chip">{it.project}</span>
          <span className="chip chip-ghost">{ROLE_LABEL[it.role]}</span>
          <SoftStopChip run={liveRun} />
          {liveRun && <MenuButton kind="run" subject={liveRun} label={it.title} className="is-inline" />}
        </span>
      </div>
      <div className="del-row">
        <span className={`dot ${running ? "dot-lime is-live" : err || needsWork ? "dot-coral" : waiting || (done && !accepted) ? "dot-amber" : ""}`} />
        <span className={`clip ${err || needsWork ? "coral" : waiting || (done && !accepted) ? "amber" : accepted ? "" : "faint"}`}>
          {statusText}
        </span>
        {/* Живой запуск знает и уровень, применённый по умолчанию; без него — то, что записано в карточке */}
        <span className="run-model-tag faint" data-tip="Модель и уровень мышления">
          {runModelLabel(liveRun ?? it, models)}{it.requested && it.requested !== (liveRun?.model ?? it.model) ? " · запрос " + it.requested : ""}
        </span>
        <a className="del-open link" href={`#/r/${it.runId}`}>
          Лента <ArrowUpRight size={12} />
        </a>
      </div>
      {/* Живой запуск знает, включён ли режим сейчас и не занят ли он агентами по слову в реплике; без него — записанное в карточке */}
      {((liveRun ? liveRun.on : it.on)?.includes(ULTRA) || liveRun?.flow) && (
        <div className="del-row">
          <UltraTag />
        </div>
      )}
      {outcome && <div className={needsWork ? "del-verdict coral" : "del-verdict faint"}>{outcome.reason}</div>}
      {liveRun?.status === "waiting" && liveRun.blockedBy ? (
        <HoldBar runId={it.runId} held={liveRun.blockedBy} plan />
      ) : queued && (liveRun?.blockedBy || liveRun?.memWait || liveRun?.guardWait) ? (
        <HoldBar runId={it.runId} held={liveRun.blockedBy} mem={liveRun.queuedWhy} guard={liveRun.guardWait} />
      ) : openDecisions.length > 0 ? (
        <div className="del-decisions">
          {openDecisions.map((d) =>
            d.k === "permission" ? (
              <PermissionCard key={d.id} runId={it.runId} it={d} />
            ) : d.k === "ask" ? (
              <AskCard key={d.id} runId={it.runId} it={d} />
            ) : (
              <PlanCard key={d.id} runId={it.runId} it={d} />
            ),
          )}
        </div>
      ) : sheet ? (
        // Лист длинный и в узкую карточку не вкладывается: отвечают на странице запуска
        <a className="del-sheet link" href={`#/r/${it.runId}`}>
          <ClipboardList size={13} className="amber" /> Опрос «{sheet.title}»: {sheet.count} вопр. — открыть <ArrowUpRight size={12} />
        </a>
      ) : waiting && workerThread?.error ? (
        <div className="del-loading" role="alert">
          <span className="coral">Запрос агента не загрузился: {workerThread.error}</span>
          <button type="button" className="btn btn-sm" onClick={() => void loadThread(it.runId)}>
            Повторить
          </button>
        </div>
      ) : waiting && !workerThread?.loaded ? (
        <div className="del-loading faint">
          <Loader2 size={12} className="spin" /> Загружаю запрос агента…
        </div>
      ) : it.summary ? (
        <div className="del-sum-wrap">
          <button className="del-sum-btn" onClick={() => setExpanded(!expanded)} aria-expanded={expanded}>
            <span className={expanded ? "" : "clip-2"}>{it.summary}</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

const LETTER_STATE = { unread: "непрочитано", read: "прочитано", moved: "уехало в новый разговор" } as const;

/**
 * Письмо между ведущими: от кого, кому, текст. Письмо никого не будит; у непрочитанного входящего — «Разобрать сейчас»:
 * клик владельца начинает ход получателя с этим письмом. Без клика оно уйдёт модели с её следующим ходом.
 */
function LetterCard({ it }: { it: Extract<RunItem, { k: "letter" }> }) {
  const [busy, setBusy] = useState(false);
  const unread = it.dir === "in" && it.state === "unread";
  const open = async () => {
    setBusy(true);
    await readLetterNow(it.to, it.id);
    setBusy(false);
  };
  return (
    <div className={`th-letter ${unread ? "is-unread" : ""}`}>
      <div className="th-letter-head">
        <Mail size={13} aria-hidden />
        <span>
          Письмо · <span className="th-letter-who">{it.fromName}</span> → <span className="th-letter-who">{it.toName}</span> · {hhmm(it.t)}
        </span>
        <span className="th-letter-state">{it.dir === "out" ? "отправлено" : LETTER_STATE[it.state ?? "read"]}</span>
      </div>
      <div className="th-letter-text">{it.text}</div>
      {unread && (
        <div className="th-letter-foot">
          <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void open()}>
            {busy ? <Loader2 size={13} className="spin" /> : <Play size={13} />} Разобрать сейчас
          </button>
          <span>или {it.toName} прочтёт его со своим следующим ходом</span>
        </div>
      )}
    </div>
  );
}

/** Строки рамки отчёта (метка ядра против подделки) — для модели; владельцу в карточке они не нужны. */
const FRAME_LINE = /^\[(Начало|Конец) [^\]\n]*· метка [0-9a-f]{12}[^\n]*$/gm;

/**
 * Отчёт исполнителя в ленте ведущего, свёрнутый: заголовок (проект и задача), время, ссылка на запуск. Раскрытый — тот
 * текст, что ушёл модели, без строк рамки. Так владелец находит «прошлый отчёт», не открывая запуск. Файлы, которые
 * исполнитель приложил, видны и под свёрнутым.
 */
function ReportCard({ it, runId }: { runId: string; it: Extract<RunItem, { k: "report" }> }) {
  const [open, setOpen] = useState(false);
  const isRun = useStore((s) => !!s.snap?.runs.some((r) => r.id === it.from));
  return (
    <div className="th-report">
      <div className="th-report-head">
        <button type="button" className="th-report-toggle" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <ChevronDown size={13} className={`th-handoff-chev ${open ? "is-open" : ""}`} />
          <span>Отчёт исполнителя · {it.title}</span>
        </button>
        <span className="th-report-meta">
          {isRun && <a href={`#/r/${it.from}`}>запуск</a>} {hhmm(it.t)}
        </span>
      </div>
      {it.delivery && !it.wait && (
        <div className={`th-report-wait ${it.delivery === "uncertain" || it.delivery === "interrupted" ? "is-ask" : ""}`}>
          {deliveryLabels[it.delivery]}
          {(it.delivery === "uncertain" || it.delivery === "interrupted") && it.reportId && it.attempt && (
            <button type="button" className="btn btn-sm" onClick={() => {
              if (window.confirm("Ты сверил историю и убедился, что ведущий получил этот отчёт? Повторной отправки не будет."))
                void confirmDelivery(runId, it.reportId!, it.attempt!);
            }}>Приём проверен</button>
          )}
        </div>
      )}
      {it.wait && (
        <div
          className="th-report-wait"
          data-tip={
            it.wait.why
              ? "Отчёт готов, но модели ещё не ушёл: у программы ведущего кончилась квота, а резерва в его списке нет. После сброса ядро отдаст отчёт само. Напишешь ведущему раньше — отчёт уйдёт вместе с твоей репликой."
              : "Отчёт готов, но модели ещё не ушёл: у ведущего работают другие исполнители, и ядро отдаст их отчёты одним ходом — так разговор перечитывается реже. Напишешь ведущему — отчёт уйдёт сразу, вместе с твоей репликой. Время ожидания — в настройках, «Отчёты исполнителей»."
          }
        >
          {it.wait.by} {it.wait.why ?? "разберёт вместе с остальными"} · {it.wait.why ? "около" : "не позже"} {hhmm(it.wait.until)}
        </div>
      )}
      <AnimatePresence initial={false}>
        {open && (
          <motion.div className="th-handoff-pack" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }}>
            {/* Пути в отчёте — от папки того запуска, который его написал */}
            <FileScope value={scopeOf({ runId, via: it.from })}>
              <div className="th-report-text">
                <Markdown source={it.text.replace(FRAME_LINE, "").replace(/\n{3,}/g, "\n\n").trim()} shots />
              </div>
            </FileScope>
          </motion.div>
        )}
      </AnimatePresence>
      {!!it.files?.length && <FileCards files={it.files} runId={runId} item={it.id} via={it.from} />}
    </div>
  );
}

/** Ссылки на запуски в заметке ядра («Разговор продолжен в новом: #/r/…») — кликабельные. */
function noteText(text: string): ReactNode {
  const parts = text.split(/(#\/r\/[\w-]+)/);
  return parts.length === 1 ? text : parts.map((p, i) => (i % 2 ? <a key={i} href={p}>{p}</a> : p));
}

/**
 * Пересменка ведущего: что и почему перенесено (строка ядра) и «где мы остановились» — факты ядра короткими строками,
 * они не зависят от модели. Вторым уровнем — «Текст для модели», ровно тот пакет, что она получила. «Вернуть прошлый
 * разговор» — только в текущем разговоре ведущего и только пока прошлый не возвращён.
 */
function HandoffCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "handoff" }> }) {
  const [open, setOpen] = useState(false);
  const current = useStore((s) => s.snap?.leads?.find((l) => l.id === it.lead)?.runId === runId);
  return (
    <div className="th-handoff">
      <div className="th-handoff-head">
        <Undo2 size={13} aria-hidden />
        <span>{it.summary}</span>
      </div>
      {it.program && <p className="th-handoff-program">Вкладка перешла на другую программу ({it.program}): прошлый разговор перенесён пакетом, без прощального хода.</p>}
      {!!it.points?.length && (
        <ul className="th-handoff-points" aria-label="Где мы остановились">
          {it.points.map((p, i) => (
            <li key={i}>{p}</li>
          ))}
        </ul>
      )}
      <div className="th-handoff-foot">
        <a href={`#/r/${it.from}`}>прошлый разговор</a>
        <button type="button" className="btn btn-sm" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
          <ChevronDown size={13} className={`th-handoff-chev ${open ? "is-open" : ""}`} /> Текст для модели
        </button>
        {it.restored ? (
          <span>Прошлый разговор возвращён</span>
        ) : (
          current && <ReturnTalk lead={it.lead} from={it.from} ctx={it.ctx} />
        )}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div className="th-handoff-pack" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }}>
            <pre>{it.pack}</pre>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}

/**
 * Исполнители, которых оборвал перезапуск ядра: одна кнопка «Продолжить оборванные (N)». Каждый получает записку «начни с
 * git status» и стартует волнами — ядро бронирует память под каждого стартовавшего. Ничего не стартует без клика.
 */
function ResumeCard({ it }: { it: Extract<RunItem, { k: "resume" }> }) {
  const [busy, setBusy] = useState(false);
  const open = it.state === "open";
  const n = it.runs.length;
  return (
    <CardShell tone={open ? "amber" : "plain"} state={it.state} icon={<Play size={15} />} title={`Перезапуск ядра оборвал исполнителей: ${n}`} meta={open ? "продолжить — твоё решение" : undefined}>
      <ul className="dcard-detail">
        {it.runs.map((r) => (
          <li key={r.id}>
            <a href={`#/r/${r.id}`}>
              {r.lead} · {r.title}
            </a>
            {r.wait ? <span className="faint"> — ждал старта</span> : null}
          </li>
        ))}
      </ul>
      {open ? (
        <>
          <p className="dcard-why">Каждому уйдёт записка: ход оборвался перезапуском, начни с git status. Стартуют волнами — следующий ждёт, пока память под предыдущего не устоится.</p>
          <div className="dcard-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              onClick={() => {
                setBusy(true);
                void resumeCut(it.id).finally(() => setBusy(false));
              }}
            >
              {busy ? <Loader2 className="spin" /> : <Play />} Продолжить оборванные ({n})
            </button>
          </div>
        </>
      ) : (
        <Closed text={it.state === "done" ? `Продолжено: ${it.started ?? 0} — стартуют волнами по памяти` : "Карточка устарела: ядро перезапускалось снова, свежая — ниже"} tone={it.state === "done" ? "lime" : "plain"} />
      )}
    </CardShell>
  );
}

/** Красивые кнопки быстрых следующих шагов под ответом Джарвиса (не блокируют свободный ввод). */
function ActionsCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "actions" }> }) {
  const [busy, setBusy] = useState<number | null>(null);
  const picked = it.picked;
  // Пересменку с кнопки получает ведущий этого разговора, а не последняя открытая вкладка
  const lead = useStore((s) => {
    const r = s.snap?.runs.find((x) => x.id === runId);
    return r ? leadOf(r) : SENIOR;
  });

  const trigger = async (idx: number) => {
    const act = it.items[idx];
    if (!act || busy !== null) return;
    setBusy(idx);
    const res = await pickAction(runId, it.id, idx);
    setBusy(null);
    if (!res) return; // ядро клик не приняло: никуда не переходим, причину показало уведомление
    if (act.href) go(act.href);
    else if (act.action === "focus_picker") openFocusPicker();
    else if (act.action === "new_session") openNewSession();
    else if (act.action === "handoff") void handoffLead(lead);
  };

  return (
    <div className={`acard ${picked !== undefined ? "is-picked" : ""}`}>
      {it.title && (
        <div className="acard-title faint">
          <Sparkles size={12} className="lime" /> {it.title}
        </div>
      )}
      <div className="acard-row">
        {it.items.map((a, idx) => {
          const isPicked = picked === idx;
          const dimmed = picked !== undefined && !isPicked;
          return (
            <button
              key={`${a.label}-${idx}`}
              type="button"
              disabled={picked !== undefined || busy !== null}
              className={`acard-btn ${a.primary && picked === undefined ? "is-primary" : ""} ${isPicked ? "is-picked" : ""} ${dimmed ? "is-dim" : ""}`}
              onClick={() => void trigger(idx)}
            >
              <span className="acard-btn-main">
                {isPicked ? <Check size={13} /> : busy === idx ? <Loader2 size={13} className="spin" /> : a.href ? <ArrowUpRight size={13} /> : <ArrowRight size={13} />}
                <span>{a.label}</span>
              </span>
              {a.hint && <span className="acard-btn-hint">{a.hint}</span>}
            </button>
          );
        })}
      </div>
    </div>
  );
}
