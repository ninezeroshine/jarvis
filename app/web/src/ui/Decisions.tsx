// Кто ждёт решения владельца: одна строка для «От тебя» на главной и списка под счётчиком острова, и сам этот список.
import { AnimatePresence, motion } from "motion/react";
import { ArrowUpRight, ClipboardList, Gauge, Hourglass, ListChecks } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Live, RunView } from "../lib/types.ts";
import { SENIOR, answerPlace, decisionText, questionText, leadHref, leadName, leadOf, type liveGroups } from "../lib/derive.ts";
import { ago, plural } from "../lib/format.ts";
import { showLead } from "../lib/leads.ts";
import { sentLead } from "../lib/review.ts";
import { href, useRoute } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { MenuButton, menuProps } from "./ContextMenu.tsx";
import { Rolling, ease } from "./primitives.tsx";

/** Карточка или лист ведущего лежат в ленте на этом же экране: прокрутить к ним. Нет их — false, пусть ведёт ссылка. */
function scrollToDecision(r: RunView): boolean {
  const cards = [...document.querySelectorAll<HTMLElement>(".jhome-body .dcard.tone-amber:not(.is-closed)")].filter((x) => !x.closest(".del-decisions"));
  const el = r.pending > 0 ? cards.at(-1) : r.survey && document.querySelector<HTMLElement>(`.jhome-body [data-survey="${CSS.escape(r.survey.id)}"]`);
  if (!el) return false;
  el.scrollIntoView({ behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth", block: "start" });
  return true;
}

/** Строка «ждёт решения»: чья работа, чего ждёт и где ответить. Ведущий открывается разговором, исполнитель — страницей запуска. */
export function DecisionRow({ r, onPick }: { r: RunView; onPick?: () => void }) {
  const route = useRoute();
  const leads = useStore((s) => s.snap?.leads) ?? [];
  const project = useStore((s) => s.snap?.projects.find((p) => p.id === r.projectId)?.name);
  const talk = r.kind === "jarvis";
  const lead = leadOf(r);
  const title = talk ? leadName(lead, leads) : `${project ?? "—"} · ${r.title}`;
  // «Сводка» телефона закрывает ленту: ссылка сначала вернёт к разговору
  const home = route.name === "jarvis" && !route.side;
  const here = home && (route.lead ?? SENIOR) === lead;
  const open = (e: React.MouseEvent) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return; // в новую вкладку — обычной ссылкой
    onPick?.();
    if (!talk) return;
    if (here && scrollToDecision(r)) e.preventDefault();
    else if (!home) (e.preventDefault(), showLead(lead, false));
  };
  return (
    <li className="menu-host" {...menuProps("run", r)}>
      <a href={talk ? leadHref(lead) : href.run(r.id)} className="jside-agent" onClick={open}>
        {r.pending > 0 ? <span className="dot dot-amber" /> : <ClipboardList size={14} className="amber" />}
        <span className="jside-agent-body">
          <span className="clip">{title}</span>
          <span className="clip amber">{decisionText(r)}</span>
          <span className="clip faint">
            {answerPlace(r, leads)}
            {!talk && lead !== SENIOR ? ` · ${leadName(lead, leads)}` : ""}
          </span>
        </span>
        <ArrowUpRight size={13} className="faint" />
      </a>
      <MenuButton kind="run" subject={r} label={title} />
    </li>
  );
}

export function QuestionRow({ session, onPick }: { session: Live; onPick?: () => void }) {
  return (
    <li>
      <a href={href.session(session.sessionId)} className="jside-agent" onClick={onPick}>
        <span className="dot dot-amber" />
        <span className="jside-agent-body">
          <span className="clip">{session.name ?? session.title ?? "Сессия"}</span>
          <span className="clip amber">{questionText(session)}</span>
        </span>
        <ArrowUpRight size={13} className="faint" />
      </a>
    </li>
  );
}

const WIDTH = 372;
/** Законченных сессий в списке острова: они ничего не держат, полный список — на «Мониторе». */
const FINISHED_MAX = 4;

/** Счётчик острова «работают · ждут решения». Клик открывает список ждущих на любом экране. */
export function WaitCounter({ groups, now }: { groups: ReturnType<typeof liveGroups>; now: number }) {
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState({ top: 72, left: 0, width: WIDTH });
  const btn = useRef<HTMLButtonElement>(null);
  const pop = useRef<HTMLDivElement>(null);
  const { working, decisions, questions, finished, waiting: n } = groups;
  const close = () => setOpen(false);

  useLayoutEffect(() => {
    if (!open || !btn.current) return;
    const r = btn.current.getBoundingClientRect();
    const width = Math.min(WIDTH, window.innerWidth - 24);
    setPos({ top: r.bottom + 10, left: Math.max(12, Math.min(window.innerWidth - width - 12, r.left + r.width / 2 - width / 2)), width });
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Element;
      // Меню строки («⋯», правая кнопка) рисуется порталом рядом: клик в нём список не закрывает
      if (btn.current?.contains(t) || pop.current?.contains(t) || t.closest?.(".cmenu")) return;
      close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || document.querySelector(".cmenu")) return;
      if (pop.current?.contains(document.activeElement)) btn.current?.focus();
      close();
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    // Меняется одна высота — это клавиатура телефона, а не окно
    const width = window.innerWidth;
    const resized = () => window.innerWidth !== width && close();
    window.addEventListener("resize", resized);
    window.addEventListener("hashchange", close);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", resized);
      window.removeEventListener("hashchange", close);
    };
  }, [open]);

  const says = `Работают: ${working}. Ждут твоего решения: ${n}`;
  return (
    <>
      <button ref={btn} type="button" className={`island-count ${n ? "has-wait" : ""} ${open ? "is-open" : ""}`} onClick={() => setOpen(!open)} aria-expanded={open} aria-label={says} data-tip-below data-tip={open ? undefined : "Работают · ждут твоего решения"}>
        <span className="island-count-work">
          <span className={`dot dot-lime ${working ? "is-live" : ""}`} />
          <Rolling value={String(working)} />
          <span className="island-sep" />
        </span>
        <span className={`dot ${n ? "dot-amber" : ""}`} />
        <Rolling value={String(n)} />
      </button>
      {createPortal(
        <AnimatePresence>
          {open && (
            <motion.div
              ref={pop}
              className="smenu-pop wait-pop"
              role="dialog"
              aria-label="Кто ждёт твоего решения"
              style={{ top: pos.top, left: pos.left, width: pos.width, maxHeight: `calc(100vh - ${pos.top + 16}px)`, transformOrigin: "top center" }}
              initial={{ opacity: 0, y: -6, scale: 0.98, filter: "blur(4px)" }}
              animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
              exit={{ opacity: 0, y: -4, scale: 0.985, filter: "blur(3px)" }}
              transition={{ duration: 0.18, ease }}
            >
              <WaitList questions={questions} decisions={decisions} finished={finished} now={now} onPick={close} />
            </motion.div>
          )}
        </AnimatePresence>,
        document.body,
      )}
    </>
  );
}

function WaitList({ questions, decisions, finished, now, onPick }: { questions: Live[]; decisions: RunView[]; finished: Live[]; now: number; onPick: () => void }) {
  const projects = useStore((s) => s.snap?.projects) ?? [];
  const tasks = useStore((s) => s.snap?.tasks) ?? [];
  const leads = useStore((s) => s.snap?.leads) ?? [];
  const mine = tasks.filter((t) => !t.done && t.section === "Жду" && !t.saved && !sentLead(t, leads)).length;
  const n = decisions.length + questions.length;
  const more = finished.length - FINISHED_MAX;
  return (
    <>
      <div className="wait-scroll">
        <div className="wait-head">
          <Hourglass size={13} className={n ? "amber" : "faint"} />
          {n ? "Ждут твоего решения" : "Никто не ждёт твоего решения"}
          {n > 0 && <span className="num amber">{n}</span>}
        </div>
        {n > 0 && (
          <ul className="jside-list">
            {questions.map((session) => <QuestionRow key={session.sessionId} session={session} onPick={onPick} />)}
            {decisions.map((r) => (
              <DecisionRow key={r.id} r={r} onPick={onPick} />
            ))}
          </ul>
        )}
        {finished.length > 0 && (
          <>
            <div className="wait-head is-quiet">
              Закончили ход <span className="num">{finished.length}</span>
            </div>
            <ul className="jside-list">
              {finished.slice(0, FINISHED_MAX).map((l) => (
                <li key={l.sessionId}>
                  <a href={href.session(l.sessionId)} className="jside-agent" onClick={onPick}>
                    <span className="dot" />
                    <span className="jside-agent-body">
                      <span className="clip">{l.name ?? l.title ?? "Сессия"}</span>
                      <span className="clip faint">
                        {projects.find((p) => p.id === l.project)?.name ?? "—"} · {ago(l.lastAt ?? l.since, now)}
                      </span>
                    </span>
                    <ArrowUpRight size={13} className="faint" />
                  </a>
                </li>
              ))}
            </ul>
          </>
        )}
      </div>
      <div className="wait-foot">
        {mine > 0 && (
          <a className="smenu-action" href={href.waiting()} onClick={onPick}>
            <ListChecks size={13} />
            <span>
              Разобрать «От тебя» · {mine} {plural(mine, ["дело", "дела", "дел"])}
            </span>
          </a>
        )}
        <a className="smenu-action" href={href.monitor()} onClick={onPick}>
          <Gauge size={13} />
          <span>{more > 0 ? `Монитор · ещё ${more} закончили ход` : "Открыть Монитор"}</span>
        </a>
      </div>
    </>
  );
}
