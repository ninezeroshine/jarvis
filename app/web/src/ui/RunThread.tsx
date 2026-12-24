// Лента запуска: реплики, поток ответа, инструменты и карточки решений владельца.
// Общая для разговора с Джарвисом и для рабочих сессий.
import { AnimatePresence, motion } from "motion/react";
import { ArrowDown, ArrowRight, ArrowUpRight, Bot, Brain, Check, ChevronDown, ClipboardList, Copy, Cpu, FilePen, FileText, FolderSearch, Globe, ListTodo, Loader2, Mail, Paperclip, Play, ScrollText, Search, ShieldCheck, ShieldQuestion, Sparkles, Terminal, Undo2, Wrench, X } from "lucide-react";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { FileRef, Mode, RunItem, WorkerRole } from "../lib/types.ts";
import { fileState, kindText, rawUrl, sizeText } from "../lib/attachments.ts";
import { askAnswer, unanswered } from "../lib/ask.ts";
import { AttachmentChip } from "./AttachmentChip.tsx";
import { ActionView, type ActionDetail } from "./ActionView.tsx";
import { answerProposal, BROWSER_NOTE, confirmDelivery, decide, effortMenu, effortsOf, ensureThread, loadThread, modelBadge, openFocusPicker, openNewSession, pickAction, queuedWords, resumeCut, runModelLabel, startAnyway, useModeOptions, useModels, useThread } from "../lib/control.ts";
import { deliveryLabels, labels } from "../../../core/work-types.ts";
import { ACCESS } from "../../../core/access.ts";
import { handoffLead, readLetterNow, restoreLeadRun } from "../lib/leads.ts";
import { SENIOR, leadOf } from "../lib/derive.ts";
import { useStore } from "../lib/store.ts";
import { hhmm, modelName, tok } from "../lib/format.ts";
import { go } from "../lib/router.ts";
import { Markdown } from "./Markdown.tsx";
import { CardShell, Closed, SoftStopChip } from "./cards.tsx";
import { DraftCard } from "./DraftCard.tsx";
import { SurveySheet } from "./SurveySheet.tsx";
import { SpecBody, SpecCard } from "./SpecCard.tsx";
import { SelectMenu, SwapText, ease } from "./primitives.tsx";
import { MenuButton, menuProps } from "./ContextMenu.tsx";
import { PREVIEW_CUT } from "../lib/menu.ts";

const TOOL_ICON: Record<string, typeof Wrench> = {
  Bash: Terminal, PowerShell: Terminal, Edit: FilePen, Write: FilePen, MultiEdit: FilePen, NotebookEdit: FilePen,
  Read: FileText, Grep: Search, Glob: FolderSearch, Agent: Bot, Task: Bot, WebFetch: Globe, WebSearch: Globe, Skill: Sparkles, TodoWrite: ListTodo,
  live_state: Sparkles, refresh_pages: ClipboardList, search_sessions: Search, tasks: ListTodo, propose_session: Play, show: ArrowUpRight,
  dispatch_worker: Bot, list_workers: ClipboardList, message_worker: Bot, stop_worker: X, attachment: Paperclip,
  self_config: Sparkles, manage_projects: FolderSearch, propose_self_upgrade: Sparkles, suggest_actions: Sparkles, project_facts: ClipboardList,
  consult: Bot, draft: FilePen, survey: ClipboardList,
};
// Подписи шагов человеческими словами; рядом с подписью лента показывает файл или команду.
const TOOL_LABEL: Record<string, string> = {
  Read: "читаю", Grep: "ищу в файлах", Glob: "ищу файлы", Edit: "правлю", MultiEdit: "правлю", Write: "записываю файл", NotebookEdit: "правлю блокнот",
  Bash: "команда", PowerShell: "команда", WebFetch: "открываю страницу", WebSearch: "ищу в интернете", TodoWrite: "веду план", Agent: "субагент", Task: "субагент", Skill: "навык",
  project_facts: "смотрю факты о проектах",
  live_state: "смотрю живые сессии и лимит", refresh_pages: "пересобираю страницы проектов", search_sessions: "ищу в истории",
  tasks: "работаю с задачами", propose_session: "готовлю предложение", show: "открываю страницу",
  dispatch_worker: "отправляю агента", list_workers: "проверяю агентов", message_worker: "пишу агенту", stop_worker: "останавливаю агента",
  attachment: "открываю вложение", consult: "спрашиваю консультанта", draft: "прошу черновик правок", survey: "готовлю вопросы",
  self_config: "обновляю настройки", manage_projects: "разбираю проекты", propose_self_upgrade: "готовлю улучшение Jarvis", suggest_actions: "подбираю быстрые шаги",
};
const short = (n: string) => n.replace(/^mcp__(.+?)__/, "");

/** quiet — разговор с Джарвисом: строка «ход за N с · контекст» скрыта, контекст и так виден в шапке разговора. */
export function RunThread({
  runId, items, compact, working, doing, quiet, onReuse, focusStep,
}: {
  runId: string; items: RunItem[]; compact?: boolean; working?: boolean; doing?: string | null; quiet?: boolean;
  /** Вернуть текст последней реплики владельца в поле ввода. */ onReuse?: (text: string) => void;
  /** Шаг из ссылки (#/r/<id>?at=<шаг>): прокрутить к нему, подсветить и поставить на него фокус. */ focusStep?: string;
}) {
  const box = useRef<HTMLDivElement>(null);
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
  const recheck = useRef<() => void>(() => undefined);
  useEffect(() => {
    const s = scroller();
    if (!s) return;
    const onScroll = () => {
      const gap = s.scrollHeight - s.scrollTop - s.clientHeight;
      stick.current = gap < 80;
      setScrolledUp(gap > 180 && !sheetRef.current);
    };
    recheck.current = onScroll;
    s.addEventListener("scroll", onScroll, { passive: true });
    // Окно ленты стало ниже (раскрылась строка острова, выросло поле ввода): событий прокрутки нет, а последняя реплика
    // ушла бы за край
    const sizes = new ResizeObserver(() => {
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
  }, [items, working]); // eslint-disable-line react-hooks/exhaustive-deps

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
      el.querySelector<HTMLElement>(".th-step")?.focus({ preventScroll: true });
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

  // Подряд идущие инструменты собираются в одну группу «шагов».
  const groups: (RunItem | RunItem[])[] = [];
  for (const it of items) {
    // журнал автоодобрений живёт на странице запуска, команда и так видна в шагах; пропущенное уровнем допуска (Авто,
    // Турбо) — строкой в ленте: без карточки прошло то, о чём на Обычном спросили бы владельца
    if (it.k === "auto" && !it.by) continue;
    if (quiet && it.k === "result") continue;
    // копии мини-ТЗ и листов, перенесённые пересменкой, называет её карточка: второй раз в ленте они не нужны
    if ((it.k === "spec" || it.k === "survey") && it.carried) continue;
    const last = groups.at(-1);
    if (it.k === "tool" && Array.isArray(last)) last.push(it);
    else if (it.k === "tool") groups.push([it]);
    else groups.push(it);
  }

  const lastItem = items.at(-1);
  const lastUserId = onReuse ? items.findLast((x) => x.k === "user")?.id : undefined;
  const showThinking = !!working && !(lastItem?.k === "text" && lastItem.streaming);

  return (
    // data-sel-*: выделение в сообщениях ленты даёт плашку действий (ui/SelectionBar.tsx), действия идут в разговор runId
    <div className={`thread ${compact ? "is-compact" : ""}`} ref={box} data-sel-scope="" data-sel-run={runId}>
      <AnimatePresence initial={false}>
        {groups.map((g) => {
          const key = Array.isArray(g) ? `steps-${g[0]!.id}` : g.id;
          return (
            <motion.div key={key} layout="position" layoutDependency={shift.current} initial={{ opacity: 0, y: 8, filter: "blur(4px)" }} animate={{ opacity: 1, y: 0, filter: "blur(0px)" }} transition={{ duration: 0.32, ease }}>
              {Array.isArray(g) ? <Steps runId={runId} items={g as Extract<RunItem, { k: "tool" }>[]} target={focusStep} /> :<Item runId={runId} it={g} onReuse={g.id === lastUserId ? reuse : undefined} />}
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
            initial={{ opacity: 0, y: 8, scale: 0.94 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 6, scale: 0.94 }}
            transition={{ duration: 0.18, ease }}
            aria-label="К последнему сообщению"
          >
            <ArrowDown size={13} /> Вниз
          </motion.button>
        )}
      </AnimatePresence>
    </div>
  );
}

/** Между двумя снимками ленты изменился только последний ответ: пришёл его следующий кусок. */
const onlyTailGrew = (a: RunItem[], b: RunItem[]) => a.length === b.length && b.at(-1)?.k === "text" && a.at(-1)?.id === b.at(-1)!.id && a.every((x, i) => x === b[i] || i === b.length - 1);

function TextReply({ runId, it }: { runId: string; it: Extract<RunItem, { k: "text" }> }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    if (!it.text) return;
    void navigator.clipboard?.writeText(it.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  };
  // Пока ответ идёт потоком, меню нет: текст ещё не целиком
  const done = !it.streaming && !!it.text.trim();
  const subject = { k: "text" as const, id: it.id, runId, text: it.text };
  return (
    <div className={`th-text-wrap ${it.streaming ? "is-streaming" : ""}`} data-sel={done ? "msg" : undefined} {...(done ? menuProps("message", subject) : {})}>
      <div className={`th-text ${it.streaming ? "is-streaming" : ""}`}>
        {it.text ? <Markdown source={it.text} /> : <span className="th-caret" />}
      </div>
      {done && (
        <span className="th-text-tools">
          <MenuButton kind="message" subject={subject} label="ответ" />
          {it.text.length > 20 && (
            <button type="button" className={`th-copy ${copied ? "is-copied" : ""}`} onClick={copy} aria-label="Скопировать ответ" data-tip-end data-tip={copied ? "Скопировано" : "Скопировать"}>
              {copied ? <Check size={12} /> : <Copy size={12} />}
            </button>
          )}
        </span>
      )}
    </div>
  );
}

/** Вложение в ленте: изображение — миниатюрой с просмотром по клику, остальное — чипом со скачиванием. Файл, удалённый по сроку, тускнеет; ядро не ответило — «Повторить». */
function SentFile({ f, onView }: { f: FileRef; onView: (f: FileRef) => void }) {
  const [state, setState] = useState<"ok" | "gone" | "error">("ok");
  const [attempt, setAttempt] = useState(0);
  const sub = `${sizeText(f.size)} · ${kindText(f)}`;
  const download = async () => {
    const s = await fileState(f.id);
    setState(s);
    if (s !== "ok") return;
    const a = document.createElement("a");
    a.href = rawUrl(f.id);
    a.download = f.name;
    a.click();
  };
  const retry = () => {
    if (f.kind !== "image") return void download();
    setState("ok");
    setAttempt(attempt + 1);
  };
  if (state === "error") return <AttachmentChip name={f.name} kind={f.kind} sub={sub} state="error" error="не загрузился: ядро не ответило" onRetry={retry} />;
  if (state === "gone") return <AttachmentChip name={f.name} kind={f.kind} sub="удалён по сроку" dim />;
  if (f.kind === "image")
    return (
      <li>
        <button type="button" className="att-shot" onClick={() => onView(f)} aria-label={`Открыть ${f.name}`} data-tip={`${f.name} · ${sub}`}>
          <img
            src={`${rawUrl(f.id)}${attempt ? `?r=${attempt}` : ""}`}
            alt={f.name}
            loading="lazy"
            onError={() => void fileState(f.id).then((s) => setState(s === "gone" ? "gone" : "error"))}
          />
        </button>
      </li>
    );
  return <AttachmentChip name={f.name} kind={f.kind} sub={sub} onOpen={() => void download()} />;
}

/** Реплика владельца: текст, вложения, копирование и «вернуть в поле» у последней реплики (вместо правки сообщения с веткой). */
function UserMessage({ runId, it, onReuse }: { runId: string; it: Extract<RunItem, { k: "user" }>; onReuse?: (text: string) => void }) {
  const [copied, setCopied] = useState(false);
  const [view, setView] = useState<FileRef | null>(null);
  const copy = () =>
    void navigator.clipboard?.writeText(it.text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    });
  const subject = { k: "user" as const, id: it.id, runId, text: it.text, reuse: onReuse ? () => onReuse(it.text) : undefined };
  return (
    <div className="th-user" data-sel={it.text ? "msg" : undefined} {...(it.text ? menuProps("message", subject) : {})}>
      {it.files && it.files.length > 0 && (
        <ul className="att-list th-files" aria-label="Вложения сообщения">
          {it.files.map((f) => (
            <SentFile key={f.id} f={f} onView={setView} />
          ))}
        </ul>
      )}
      {it.text && <div className="th-user-text">{it.text}</div>}
      <span className="th-user-tools">
        {it.text && onReuse && (
          <button type="button" className="th-user-btn" onClick={() => onReuse(it.text)} aria-label="Вернуть сообщение в поле ввода" data-tip-end data-tip="Вернуть в поле ввода">
            <Undo2 size={12} />
          </button>
        )}
        {it.text && (
          <button type="button" className={`th-user-btn ${copied ? "is-copied" : ""}`} onClick={copy} aria-label="Скопировать сообщение" data-tip-end data-tip={copied ? "Скопировано" : "Скопировать"}>
            {copied ? <Check size={12} /> : <Copy size={12} />}
          </button>
        )}
        {it.text && <MenuButton kind="message" subject={subject} label="сообщение" className="th-user-btn" />}
        <span className="th-time">{hhmm(it.t)}</span>
      </span>
      <ActionView detail={view ? { kind: "image", file: view, origin: { kind: "attachment", text: view.name } } : null} onClose={() => setView(null)} />
    </div>
  );
}

/**
 * Картинка, которую увидел агент, под строкой шага: миниатюра, по клику — подробный вид с источником. Пока грузится —
 * заглушка того же размера; файла уже нет (срок хранения вышел) — тусклая плитка со словами; ядро не ответило — «повторить».
 */
function SeenShot({ f, onOpen }: { f: FileRef; onOpen: () => void }) {
  const [state, setState] = useState<"loading" | "ok" | "gone" | "error">("loading");
  const [attempt, setAttempt] = useState(0);
  const failed = () => void fileState(f.id).then((s) => setState(s === "gone" ? "gone" : "error"));
  if (state === "gone")
    return (
      <li className="th-shot is-miss" data-tip={`${f.name}: срок хранения вышел, ядро удалило файл`}>
        срок хранения вышел
      </li>
    );
  if (state === "error")
    return (
      <li>
        <button
          type="button"
          className="th-shot is-miss"
          onClick={() => {
            setState("loading");
            setAttempt(attempt + 1);
          }}
          data-tip="Ядро не отдало картинку. Нажми, чтобы повторить"
        >
          не загрузилась · повторить
        </button>
      </li>
    );
  return (
    <li>
      <button type="button" className={`th-shot ${state === "loading" ? "skel" : "is-ready"}`} onClick={onOpen} aria-label={`Открыть ${f.name}`} data-tip={`${f.name} · ${sizeText(f.size)}${f.width && f.height ? ` · ${f.width}×${f.height}` : ""}`}>
        <img key={attempt} src={`${rawUrl(f.id)}${attempt ? `?r=${attempt}` : ""}`} alt={f.name} loading="lazy" decoding="async" onLoad={() => setState("ok")} onError={failed} />
      </button>
    </li>
  );
}

/** memo: запись ленты не меняется, а заменяется — кусок ответа перерисовывает свою запись, а не все шестьсот. */
const Item = memo(function Item({ runId, it, onReuse }: { runId: string; it: RunItem; onReuse?: (text: string) => void }) {
  switch (it.k) {
    case "user":
      return <UserMessage runId={runId} it={it} onReuse={onReuse} />;
    case "text":
      return <TextReply runId={runId} it={it} />;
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
    case "report":
      return <ReportCard runId={runId} it={it} />;
    case "resume":
      return <ResumeCard it={it} />;
    case "note":
      return <div className={`th-note tone-${it.tone}`}>{noteText(it.text)}</div>;
    case "auto":
      return (
        <div className={`th-note tone-${it.by === "turbo" ? "amber" : "plain"}`} data-tip={it.command}>
          {it.label}: <code className="clip">{it.command}</code>
        </div>
      );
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

interface StepsProps {
  runId: string;
  items: Extract<RunItem, { k: "tool" }>[];
  /** Шаг из ссылки: группа раскрыта, строка подсвечена. */
  target?: string;
}
/** Группа собирается заново на каждый рендер ленты, поэтому сравниваются сами шаги, а не массив. */
const sameSteps = (a: StepsProps, b: StepsProps) => a.runId === b.runId && a.target === b.target && a.items.length === b.items.length && a.items.every((x, i) => x === b.items[i]);

const Steps = memo(function Steps({ runId, items, target }: StepsProps) {
  const sessionId = useStore((s) => s.snap?.runs.find((r) => r.id === runId)?.sessionId ?? null);
  const [open, setOpen] = useState<string | null>(null);
  const [detail, setDetail] = useState<ActionDetail | null>(null);
  const [all, setAll] = useState(false);
  const many = items.length > 5 && !all && !(target && items.some((t) => t.id === target));
  const shown = many ? [...items.slice(0, 2), null, ...items.slice(-2)] : items;
  return (
    <div className="th-steps">
      {shown.map((t): ReactNode => {
        if (!t)
          return (
            <button key="more" className="th-step th-step-more" onClick={() => setAll(true)}>
              <ChevronDown size={13} /> ещё {items.length - 4}
            </button>
          );
        const name = short(t.name);
        // Браузер агентов (вторая приставка — расширение браузера, оно встречается в старых журналах): что агент делает и на каком сайте, ядро уже написало словами
        const inBrowser = t.name.startsWith("mcp__chrome-devtools__") || t.name.startsWith("mcp__claude-in-chrome__");
        const Icon = TOOL_ICON[name] ?? (t.name.startsWith("mcp__") ? Globe : Wrench);
        const isOpen = open === t.id;
        const label = inBrowser ? "браузер" : (TOOL_LABEL[name] ?? name);
        const toggle = () => setOpen(isOpen ? null : t.id);
        const showImage = t.images?.[0] ? () => setDetail({ kind: "image", file: t.images![0]!, origin: t.origin, step: [label, t.target].filter(Boolean).join(" · ") }) : undefined;
        const stepText = [label, t.target].filter(Boolean).join(" · ");
        const showOutput = () => setDetail({ kind: "output", runId, stepId: t.id, step: stepText });
        const subject = { t, runId, label, sessionId, open: isOpen, toggle: t.preview ? toggle : undefined, showImage, showOutput };
        return (
          <div key={t.id} className={`th-step-wrap ${target === t.id ? "is-target" : ""}`} data-step={t.id} {...menuProps("tool", subject)}>
            {/* Шаг без вывода не отключён, а только помечен: отключённая кнопка не берёт фокус, и меню с клавиатуры до неё не дотянется */}
            <button className={`th-step is-${t.status}`} onClick={() => t.preview && toggle()} aria-disabled={!t.preview || undefined} aria-expanded={t.preview ? isOpen : undefined}>
              <span className="th-step-icon">{t.status === "run" ? <Loader2 size={13} className="spin" /> : <Icon size={13} />}</span>
              <span className="th-step-name">{label}</span>
              {t.target && <span className={inBrowser ? "clip faint" : "mono clip faint"}>{t.target}</span>}
              {t.status === "err" && <X size={13} className="coral" />}
            </button>
            <MenuButton kind="tool" subject={subject} label={[label, t.target].filter(Boolean).join(" · ")} />
            <AnimatePresence initial={false}>
              {isOpen && t.preview && (
                <motion.div className="th-preview-wrap" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }}>
                  <pre className="th-preview mono">{t.preview}</pre>
                  {t.preview.length >= PREVIEW_CUT && (
                    <button type="button" className="th-preview-more" onClick={showOutput}>
                      <ScrollText size={13} /> Весь вывод
                    </button>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
            {(t.images?.length || t.imagesLost) && (
              <ul className="th-shots" aria-label="Картинки, которые увидел агент">
                {t.images?.map((f) => (
                  <SeenShot key={f.id} f={f} onOpen={() => setDetail({ kind: "image", file: f, origin: t.origin, step: [label, t.target].filter(Boolean).join(" · ") })} />
                ))}
                {t.imagesLost && (
                  <li className="th-shot-lost" data-tip="Картинку агент видел, но ядро её не сохранило: в ленте её не будет">
                    не сохранено: {t.imagesLost}
                  </li>
                )}
              </ul>
            )}
          </div>
        );
      })}
      <ActionView detail={detail} onClose={() => setDetail(null)} />
    </div>
  );
}, sameSteps);

// ---------- карточки решений ----------

/**
 * Одно решение на карточку. Пока запрос в пути, кнопки неактивны, а на нажатой крутится индикатор: клик виден
 * сразу и второй раз не уйдёт. Запросы из lib/control.ts при отказе ядра возвращают null — тогда кнопки оживают,
 * а причину показывает уведомление. При успехе карточку закрывает событие ленты.
 */
function useSend() {
  const [busy, setBusy] = useState<string | null>(null);
  const send = (key: string, request: () => Promise<unknown>) => {
    if (busy) return;
    setBusy(key);
    void request().then((r) => r === null && setBusy(null));
  };
  return { busy, send };
}

function AskCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "ask" }> }) {
  const [own, setOwn] = useState<Record<string, string>>({});
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const { busy, send: submit } = useSend();
  const open = it.state === "open";
  const send = (answers: Record<string, string>, key = "all") => submit(key, () => decide(runId, it.id, { kind: "ask", answers }));
  // Одиночный вопрос отвечается кликом по варианту; кнопка появляется, когда ответ вписан своим текстом
  const single = it.questions.length === 1 && !it.questions[0]!.multiSelect;
  const left = unanswered(it.questions, picked, own);
  const sendAll = () => send(Object.fromEntries(it.questions.map((q) => [q.question, askAnswer(q.options.map((o) => o.label), picked[q.question] ?? [], own[q.question] ?? "")])));

  return (
    <CardShell tone="amber" state={it.state} icon={<ShieldQuestion size={15} />} title={it.questions.length > 1 ? "Несколько вопросов" : (it.questions[0]?.header || "Вопрос")} meta={open ? "ждёт ответа" : undefined}>
      {it.questions.map((q) => {
        const ans = it.answers?.[q.question];
        return (
          <div key={q.question} className="ask-q">
            <p className="ask-text">{q.question}</p>
            {open ? (
              <>
                <div className="ask-options">
                  {q.options.map((o, i) => {
                    const rec = /рекоменд/i.test(o.label + o.description) || (i === 0 && q.options.length > 1 && /\(рекомендую\)/i.test(o.description));
                    const sel = picked[q.question]?.includes(o.label);
                    return (
                      <button
                        key={o.label}
                        className={`ask-opt ${sel || busy === o.label ? "is-picked" : ""}`}
                        disabled={!!busy}
                        onClick={() => {
                          if (single) return send({ [q.question]: askAnswer(q.options.map((x) => x.label), [o.label], own[q.question] ?? "") }, o.label);
                          setPicked((p) => {
                            const cur = p[q.question] ?? [];
                            // Повторный клик снимает отметку в любом вопросе: в ответ уходит всё выделенное вместе со своим текстом,
                            // и заменить вариант текстом можно только сняв его.
                            const next = cur.includes(o.label) ? cur.filter((x) => x !== o.label) : q.multiSelect ? [...cur, o.label] : [o.label];
                            return { ...p, [q.question]: next };
                          });
                        }}
                      >
                        <span className="ask-opt-label">
                          {busy === o.label && <Loader2 size={13} className="spin" />}
                          {o.label.replace(/\s*\(рекомендую\)/i, "")}
                          {rec && <span className="chip chip-lime">рекомендую</span>}
                        </span>
                        {o.description && <span className="ask-opt-desc">{o.description.replace(/\s*\(рекомендую\)/i, "")}</span>}
                      </button>
                    );
                  })}
                </div>
                <input
                  className="ask-own"
                  placeholder="Свой ответ…"
                  disabled={!!busy}
                  value={own[q.question] ?? ""}
                  onChange={(e) => setOwn((s) => ({ ...s, [q.question]: e.target.value }))}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && single && !left.length) sendAll();
                  }}
                />
              </>
            ) : (
              <Closed text={ans ? `Ответ: ${ans}` : it.state === "expired" ? "Вопрос закрыт без ответа" : "Отвечено"} tone={ans ? "lime" : "plain"} />
            )}
          </div>
        );
      })}
      {open && (!single || !left.length) && (
        <div className="dcard-actions">
          <button className="btn btn-primary" disabled={!!busy || left.length > 0} onClick={sendAll}>
            {busy === "all" && <Loader2 className="spin" />} Ответить
          </button>
          {left.length > 0 && (
            <span className="faint ask-left" role="status">
              {left.length === it.questions.length ? "Отметь вариант или впиши свой ответ" : `Ещё без ответа: ${left.map((q) => q.header || q.question).join(", ")}`}
            </span>
          )}
        </div>
      )}
    </CardShell>
  );
}

function PermissionCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "permission" }> }) {
  const { busy, send } = useSend();
  const answer = (key: string, d: Record<string, unknown>) => send(key, () => decide(runId, it.id, { kind: "permission", ...d }));
  const open = it.state === "open";
  const Icon = TOOL_ICON[short(it.tool)] ?? Wrench;
  const isEdit = ["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(it.tool);
  // Кнопку рисует признак от ядра; само право ядро проверяет по своей записи об этой карточке.
  const grant = it.runGrant?.join(", ");
  // runGrantWhat — категория рутины (серверы, чтение вне проекта); иначе runGrantRule есть только у загрузки файлов на сайт;
  // без обоих разрешение — на программу деплоя
  const routine = it.runGrantWhat;
  const upload = !routine && !!it.runGrantRule;
  if (!open)
    return <Closed text={`${it.title} — ${it.state === "allowed" ? "разрешено" : it.state === "denied" ? "отклонено" : "запрос закрыт"}`} tone={it.state === "allowed" ? "lime" : it.state === "denied" ? "coral" : "plain"} />;
  return (
    <CardShell tone="amber" state={it.state} icon={<Icon size={15} />} title={it.title} meta="нужно разрешение">
      <pre className="dcard-detail mono">{it.detail}</pre>
      {it.hint && <p className="dcard-why">{it.hint}</p>}
      <div className="dcard-actions">
        <button className="btn btn-primary" disabled={!!busy} onClick={() => answer("allow", { allow: true })}>
          {busy === "allow" ? <Loader2 className="spin" /> : <Check />} Разрешить
        </button>
        {grant && (
          <button
            className="btn"
            disabled={!!busy}
            onClick={() => answer("run", { allow: true, forRun: true })}
            data-tip={
              routine
                ? `Такие действия пойдут без карточки, пока агент не закончит ход. Рядом с push, деплоем, удалением чужого или обращением к ядру карточка останется. Навсегда это включается в настройках. Действия видны на странице запуска, там же отзыв.`
                : upload
                  ? `Файлы из папки проекта и временной папки пойдут на ${grant} без карточки, пока агент не закончит ход. Файл из другого места придёт карточкой. Отправки видны на странице запуска, там же отзыв.`
                  : `Деплой через ${grant} пойдёт без карточки, пока агент не закончит ход. Команды видны на странице запуска, там же отзыв.`
            }
          >
            {busy === "run" && <Loader2 className="spin" />} {routine ? `Разрешить ${routine} до конца этого запуска` : upload ? `Разрешить загрузки на ${grant} до конца этого запуска` : `Разрешить ${grant} до конца этого запуска`}
          </button>
        )}
        {isEdit && (
          <button className="btn" disabled={!!busy} onClick={() => answer("always", { allow: true, always: true })}>
            {busy === "always" && <Loader2 className="spin" />} Разрешать правки до конца
          </button>
        )}
        <button className="btn btn-ghost" disabled={!!busy} onClick={() => answer("deny", { allow: false })}>
          {busy === "deny" && <Loader2 className="spin" />} Отклонить
        </button>
      </div>
    </CardShell>
  );
}

function PlanCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "plan" }> }) {
  const [fb, setFb] = useState("");
  const [revising, setRevising] = useState(false);
  const { busy, send } = useSend();
  const answer = (key: string, d: Record<string, unknown>) => send(key, () => decide(runId, it.id, { kind: "plan", ...d }));
  const open = it.state === "open";
  return (
    <CardShell tone={open ? "amber" : "plain"} state={it.state} icon={<ClipboardList size={15} />} title="План готов" meta={open ? "утверди или попроси доработать" : undefined}>
      <div className="dcard-plan">
        <Markdown source={it.plan} />
      </div>
      {open ? (
        revising ? (
          <div className="dcard-revise">
            <textarea autoFocus value={fb} disabled={!!busy} onChange={(e) => setFb(e.target.value)} placeholder="Что поправить в плане?" rows={3} />
            <div className="dcard-actions">
              <button className="btn btn-primary" disabled={!fb.trim() || !!busy} onClick={() => answer("revise", { approve: false, feedback: fb.trim() })}>
                {busy === "revise" && <Loader2 className="spin" />} Отправить замечания
              </button>
              <button className="btn btn-ghost" disabled={!!busy} onClick={() => setRevising(false)}>
                Отмена
              </button>
            </div>
          </div>
        ) : (
          <div className="dcard-actions">
            <button className="btn btn-primary" disabled={!!busy} onClick={() => answer("edits", { approve: true, mode: "acceptEdits" })}>
              {busy === "edits" ? <Loader2 className="spin" /> : <Play />} Утвердить, правки сами
            </button>
            <button className="btn" disabled={!!busy} onClick={() => answer("confirm", { approve: true, mode: "default" })}>
              {busy === "confirm" && <Loader2 className="spin" />} Утвердить, с подтверждением
            </button>
            <button className="btn btn-ghost" disabled={!!busy} onClick={() => setRevising(true)}>
              Доработать
            </button>
          </div>
        )
      ) : (
        <Closed
          text={
            it.state === "approved" && it.held
              ? "План утверждён — правки начнутся, когда в папке проекта закончит исполнитель другого ведущего"
              : it.state === "approved"
                ? "План утверждён — агент работает"
                : it.state === "revise"
                  ? `Отправлено на доработку: ${it.feedback ?? ""}`
                  : "План закрыт"
          }
          tone={it.state === "approved" && !it.held ? "lime" : "plain"}
        />
      )}
    </CardShell>
  );
}

function ProposalCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "proposal" }> }) {
  const models = useModels();
  const [model, setModel] = useState(it.model);
  const [mode, setMode] = useState<Mode>(it.mode);
  const modes = useModeOptions(model);
  const [effort, setEffort] = useState(it.effort ?? "");
  const { busy, send } = useSend();
  const open = it.state === "open";
  // Сменили модель, а у неё такого уровня нет — уровень возвращается к «по умолчанию»
  const pickModel = (m: string) => {
    setModel(m);
    if (effort && !effortsOf(m, models).includes(effort)) setEffort("");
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
            <SelectMenu
              value={effort}
              onChange={setEffort}
              icon={<Brain size={13} />}
              ariaLabel="Уровень мышления"
              options={effortMenu(model, models, effort).map((o) => ({ ...o, label: `мышление: ${o.label}` }))}
            />
            <SelectMenu
              value={mode}
              onChange={(v) => setMode(v as Mode)}
              icon={<ShieldCheck size={13} />}
              ariaLabel="Режим"
              options={modes}
            />
          </div>
          <div className="dcard-actions">
            <button
              className="btn btn-primary"
              disabled={!!busy}
              onClick={() =>
                send("start", async () => {
                  const r = await answerProposal(runId, it.id, true, { model, mode, effort });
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
 * текст, что ушёл модели, без строк рамки. Так владелец находит «прошлый отчёт», не открывая запуск.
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
        <div className="th-report-wait">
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
            <pre>{it.text.replace(FRAME_LINE, "").replace(/\n{3,}/g, "\n\n").trim()}</pre>
          </motion.div>
        )}
      </AnimatePresence>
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
 * разговор» — с ценой и тем, что возврат перенесёт обратно. Кнопка — только в текущем разговоре ведущего и только пока
 * прошлый не возвращён: ядро остальное и так отвергнет.
 */
function HandoffCard({ runId, it }: { runId: string; it: Extract<RunItem, { k: "handoff" }> }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const current = useStore((s) => s.snap?.leads?.find((l) => l.id === it.lead)?.runId === runId);
  const back = async () => {
    setBusy(true);
    await restoreLeadRun(it.lead, it.from);
    setBusy(false);
  };
  const cost = `дорогой ход: весь прошлый разговор, ${Math.round(it.ctx / 1000)} тыс. токенов, запишется заново. Из этого разговора прошлый узнает только реплики и ответы строкой; мини-ТЗ и листы перенесутся`;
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
          current &&
          !it.program && (
            <>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void back()}>
                {busy ? <Loader2 size={13} className="spin" /> : <ArrowUpRight size={13} />} Вернуть прошлый разговор
              </button>
              <span className="faint">{cost}</span>
            </>
          )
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
