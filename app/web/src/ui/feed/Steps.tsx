// Шаги ленты: группа инструментов и мыслей, блок субагента со своими шагами, картинки, которые увидел агент.
import { AnimatePresence, motion } from "motion/react";
import { ChevronDown, Globe, Loader2, ScrollText, ShieldOff, Wrench, X } from "lucide-react";
import { Fragment, memo, useContext, useState, type ReactNode } from "react";
import type { FileRef, RunItem } from "../../lib/types.ts";
import { fileState, rawUrl, sizeText } from "../../lib/attachments.ts";
import { hiddenThoughts, useOpenSet, type FeedLevel } from "../../lib/feed.ts";
import { Feed, attachmentCover, diskPicture, useFileScope, type Source } from "../../lib/files.ts";
import { PREVIEW_CUT } from "../../lib/menu.ts";
import { useStore } from "../../lib/store.ts";
import { ActionView, type StepOutput } from "../ActionView.tsx";
import { AgentBlock, BgTask, isAgentStep } from "../AgentBlock.tsx";
import { MenuButton, menuProps } from "../ContextMenu.tsx";
import { StepDiffView } from "../Diff.tsx";
import { StepRow } from "../StepRow.tsx";
import { ThoughtRow } from "../Thought.tsx";
import { ease } from "../primitives.tsx";
import { stepShots } from "./gallery.ts";
import { TOOL_ICON, isBrowser, labelOf, passesOf, short, textOf, type Pass, type ToolStep } from "./tools.ts";

/**
 * Картинка, которую увидел агент, под строкой шага: миниатюра, по клику — просмотрщик с источником. Пока грузится —
 * заглушка того же размера; файла уже нет (срок хранения вышел) — тусклая плитка со словами; ядро не ответило — «повторить».
 */
function SeenShot({ f, onOpen }: { f: FileRef; onOpen: () => void }) {
  const [state, setState] = useState<"loading" | "ok" | "gone" | "error">("loading");
  // Сначала лёгкая копия, со второй попытки — сама картинка
  const [attempt, setAttempt] = useState(0);
  const failed = () => void fileState(f.id).then((s) => (s === "ok" && !attempt ? setAttempt(1) : setState(s === "gone" ? "gone" : "error")));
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
        <img key={attempt} src={attempt ? `${rawUrl(f.id)}?r=${attempt}` : attachmentCover(f.id)} alt={f.name} loading="lazy" decoding="async" onLoad={() => setState("ok")} onError={failed} />
      </button>
    </li>
  );
}

export type StepItem = Extract<RunItem, { k: "tool" | "think" | "auto" }>;
const passTone = (p: Pass) => (p.by === "turbo" ? "amber" : "faint");

/** То же, что SeenShot, но с диска: файл мог уже смениться или исчезнуть — тогда путь остаётся в строке шага. */
function DiskShot({ path, scope, t, onOpen }: { path: string; scope: string; t: number; onOpen: () => void }) {
  const [state, setState] = useState<"loading" | "ok" | "none">("loading");
  const name = path.split(/[\\/]/).at(-1)!;
  if (state === "none") return null;
  return (
    <li>
      <button type="button" className={`th-shot ${state === "loading" ? "skel" : "is-ready"}`} onClick={onOpen} aria-label={`Открыть ${name}`} data-tip={name}>
        <img src={diskPicture({ path, kind: "image", mtime: t }, scope)} alt={name} loading="lazy" decoding="async" onLoad={() => setState("ok")} onError={() => setState("none")} />
      </button>
    </li>
  );
}

/** Сколько картинок свёрнутых шагов видно полосой: дальше — раскрыть шаги. */
const STRIP = 8;

interface SubagentProps {
  runId: string;
  it: Extract<RunItem, { k: "tool" }>;
  /** Шаги субагентов ленты по вызову, который их запустил. */
  inside: ReadonlyMap<string, StepItem[]>;
  target?: string;
  level: FeedLevel;
}
/** Шаги всех уровней: субагент запускает и своих субагентов. */
const deep = (inside: SubagentProps["inside"], id: string): StepItem[] => (inside.get(id) ?? []).flatMap((x) => [x, ...(isAgentStep(x) ? deep(inside, x.id) : [])]);
const sameSubagent = (a: SubagentProps, b: SubagentProps) => {
  if (a.runId !== b.runId || a.it !== b.it || a.target !== b.target || a.level !== b.level) return false;
  const [x, y] = [deep(a.inside, a.it.id), deep(b.inside, b.it.id)];
  return x.length === y.length && x.every((s, i) => s === y[i]);
};
export const Subagent = memo(function Subagent({ runId, it, inside, target, level }: SubagentProps) {
  const [isOpen, toggle] = useOpenSet(level === "full");
  const all = deep(inside, it.id);
  const open = isOpen("") || (!!target && all.some((x) => x.id === target));
  const parts: (StepItem | StepItem[])[] = [];
  if (open)
    for (const x of inside.get(it.id) ?? []) {
      const last = parts.at(-1);
      if (isAgentStep(x)) parts.push(x);
      else if (Array.isArray(last)) last.push(x);
      else parts.push([x]);
    }
  return (
    <AgentBlock runId={runId} it={it} steps={all.length} open={open} onToggle={() => toggle("")}>
      {parts.map((p) =>
        Array.isArray(p) ? <Steps key={p[0]!.id} runId={runId} items={p} target={target} level={level} nested /> : isAgentStep(p) ? <Subagent key={p.id} runId={runId} it={p} inside={inside} target={target} level={level} /> : null,
      )}
    </AgentBlock>
  );
}, sameSubagent);

interface StepsProps {
  runId: string;
  level: FeedLevel;
  /** Внутри блока субагента: чей шаг, сказано его шапкой. */
  nested?: boolean;
  items: StepItem[];
  /** Шаг из ссылки: группа раскрыта, строка подсвечена. */
  target?: string;
}
/** Группа собирается заново на каждый рендер ленты, поэтому сравниваются сами шаги, а не массив. */
const sameSteps = (a: StepsProps, b: StepsProps) => a.runId === b.runId && a.target === b.target && a.level === b.level && a.items.length === b.items.length && a.items.every((x, i) => x === b.items[i]);

export const Steps = memo(function Steps({ runId, items: all_, target, level, nested }: StepsProps) {
  const feed = useContext(Feed);
  // «Без вопроса» — подпись своего шага; отдельной строкой остаётся только пропуск, чьего шага в группе нет
  const passes = passesOf(all_), told = new Set([...passes.values()].map((p) => p.id));
  const items = all_.filter((x) => !told.has(x.id));
  const sessionId = useStore((s) => s.snap?.runs.find((r) => r.id === runId)?.sessionId ?? null);
  const full = level === "full";
  const [isShown, flip] = useOpenSet(full);
  const [detail, setDetail] = useState<StepOutput | null>(null);
  const [all, setAll] = useState(false);
  const many = items.length > 5 && !all && !full && !(target && items.some((t) => t.id === target));
  const shown = many ? [...items.slice(0, 2), null, ...items.slice(-2)] : items;
  const scope = useFileScope();
  const view = (s: Source, t: ToolStep) => feed.open(s, { item: t.id });
  const shotsOf = (t: ToolStep): ReactNode[] =>
    stepShots(t, scope).map((s) => (s.from === "disk" ? <DiskShot key={t.id} path={s.path} scope={scope} t={t.t} onOpen={() => view(s, t)} /> : <SeenShot key={s.file.id} f={s.file} onOpen={() => view(s, t)} />));
  return (
    <div className="th-steps">
      {shown.map((t): ReactNode => {
        if (!t) {
          const hidden = items.slice(2, -2);
          const strip = hidden.flatMap((x) => (x.k === "tool" ? shotsOf(x) : []));
          const quiet = hidden.flatMap((x): Pass[] => (x.k === "auto" ? [x] : passes.has(x.id) ? [passes.get(x.id)!] : []));
          return (
            <Fragment key="more">
              <button className="th-step th-step-more" onClick={() => setAll(true)}>
                <ChevronDown size={13} /> ещё {items.length - 4}
                {hiddenThoughts(hidden.filter((x) => x.k === "think").length)}
                {quiet.length > 0 && <span className={passTone(quiet.find((p) => p.by === "turbo") ?? quiet[0]!)}>без вопроса: {quiet.length}</span>}
              </button>
              {strip.length > 0 && (
                <ul className="th-shots" aria-label="Картинки из свёрнутых шагов">
                  {strip.slice(0, STRIP)}
                  {strip.length > STRIP && (
                    <li>
                      <button type="button" className="th-shot is-miss" onClick={() => setAll(true)}>
                        ещё {strip.length - STRIP}
                      </button>
                    </li>
                  )}
                </ul>
              )}
            </Fragment>
          );
        }
        if (t.k === "think") return <ThoughtRow key={t.id} text={t.text} ms={t.ms} open={isShown(t.id)} onToggle={() => flip(t.id)} />;
        if (t.k === "auto")
          return (
            <div key={t.id} className="th-step-wrap">
              <StepRow
                className="th-step"
                head={
                  <span className={`th-step-icon ${passTone(t)}`}>
                    <ShieldOff size={13} />
                  </span>
                }
                target={t.command}
                step={{}}
                open={isShown(t.id)}
                onToggle={() => flip(t.id)}
              />
              <div className={`th-pass ${passTone(t)}`}>{t.label}</div>
              {isShown(t.id) && <pre className="th-preview mono">{t.command}</pre>}
            </div>
          );
        const inBrowser = isBrowser(t);
        const Icon = TOOL_ICON[short(t.name)] ?? (t.name.startsWith("mcp__") ? Globe : Wrench);
        const isOpen = isShown(t.id);
        const label = labelOf(t);
        const toggle = () => flip(t.id);
        // У правки раскрывается сама правка: ответ инструмента о ней повторяет те же строки
        const body = !!(t.diff || t.preview);
        const picture = t.images?.length ? stepShots(t, scope)[0] : undefined;
        const showImage = picture && (() => view(picture, t));
        const pass = passes.get(t.id);
        const stepText = textOf(t);
        const shots = shotsOf(t);
        const showOutput = () => setDetail({ runId, stepId: t.id, step: stepText });
        const subject = { t, runId, label, sessionId, open: isOpen, toggle: body ? toggle : undefined, showImage, showOutput };
        return (
          <div key={t.id} className={`th-step-wrap ${target === t.id ? "is-target" : ""} ${isOpen && body ? "is-open" : ""}`} data-step={t.id} {...menuProps("tool", subject)}>
            <StepRow
              className={`th-step is-${t.status}`}
              head={
                <>
                  <span className="th-step-icon">{t.status === "run" ? <Loader2 size={13} className="spin" /> : <Icon size={13} />}</span>
                  <span className="th-step-name">{label}</span>
                </>
              }
              target={nested ? t.target.replace(/^субагент · /, "") : t.target}
              plain={inBrowser}
              step={t}
              diff={t.diff}
              open={isOpen}
              onToggle={body ? toggle : undefined}
            >
              {t.status === "err" && <X size={13} className="coral" />}
              {t.status === "cut" && <span className="faint th-step-cut">прерван</span>}
            </StepRow>
            <MenuButton kind="tool" subject={subject} label={stepText} />
            {pass && (
              <div className={`th-pass ${passTone(pass)}`} data-tip={pass.command}>
                {pass.label}
              </div>
            )}
            <AnimatePresence initial={false}>
              {isOpen && body && (
                <motion.div className="th-preview-wrap" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} transition={{ duration: 0.22, ease }}>
                  {t.diff ? <StepDiffView diff={t.diff} file={t.file} runId={runId} stepId={t.id} /> : <pre className="th-preview mono">{t.preview}</pre>}
                  {!t.diff && t.preview && t.preview.length >= PREVIEW_CUT && (
                    <button type="button" className="th-preview-more" onClick={showOutput}>
                      <ScrollText size={13} /> Весь вывод
                    </button>
                  )}
                </motion.div>
              )}
            </AnimatePresence>
            {t.task?.kind === "shell" && t.task.bg && <BgTask runId={runId} task={t.task} />}
            {(shots.length > 0 || t.imagesLost) && (
              <ul className="th-shots" aria-label="Картинки, которые увидел агент">
                {shots}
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
