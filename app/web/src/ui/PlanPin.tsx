// План агента: один список с отметками, закреплённый над лентой, и переключатель подробности ленты рядом с ним.
import { ChevronDown, Circle, CircleCheck, CircleDot, ListTodo, Rows3 } from "lucide-react";
import { useState } from "react";
import type { RunItem } from "../lib/types.ts";
import { FEED_LEVELS, nextFeedLevel, useFeedLevel } from "../lib/feed.ts";
import { PHONE } from "../lib/phone.ts";
import { SwapText, useMedia } from "./primitives.tsx";

type Todos = Extract<RunItem, { k: "todos" }>;
const KEY = "jarvis:plan-open";
const saved = () => {
  try {
    return localStorage.getItem(KEY) !== "0";
  } catch {
    return true;
  }
};
const MARK = { todo: Circle, doing: CircleDot, done: CircleCheck };
const WORD = { todo: "не начато", doing: "в работе", done: "сделано" };

export function FeedLevelButton() {
  const level = useFeedLevel();
  const now = FEED_LEVELS.find((l) => l.value === level)!;
  return (
    <button type="button" className="feed-level" onClick={nextFeedLevel} aria-label={`Подробность ленты: ${now.label}, ${now.hint}. Переключить`} data-tip-end data-tip-below data-tip={`Подробность ленты: ${now.hint} · Ctrl+O`}>
      <Rows3 size={13} /> <SwapText text={now.label} />
    </button>
  );
}

/** compact — боковая панель; на ней и на телефоне место дорого, список раскрывается кликом. */
export function FeedTop({ todos, compact }: { todos?: Todos; compact?: boolean }) {
  const phone = useMedia(PHONE);
  return (
    <div className="th-top">
      {todos && todos.items.length > 0 && <Plan todos={todos} compact={compact || phone} />}
      <FeedLevelButton />
    </div>
  );
}

function Plan({ todos: { items }, compact }: { todos: Todos; compact?: boolean }) {
  const done = items.filter((x) => x.state === "done").length;
  const all = done === items.length;
  const current = items.find((x) => x.state === "doing");
  // Выполненный план сворачивается сам; клик после этого действует на показанное
  const [own, setOwn] = useState<{ open: boolean; all: boolean } | null>(null);
  const open = own && own.all === all ? own.open : !all && !compact && saved();
  const toggle = () => {
    setOwn({ open: !open, all });
    if (all || compact) return;
    try {
      localStorage.setItem(KEY, open ? "0" : "1");
    } catch {
      // хранилище закрыто: выбор действует до перезагрузки вкладки
    }
  };
  return (
    <section className="plan-pin" aria-label="План агента">
      <button type="button" className="plan-pin-head" onClick={toggle} aria-expanded={open}>
        <ListTodo size={14} />
        <b>{all ? "План выполнен" : "План"}</b>
        <span className="num faint">
          {done} из {items.length}
        </span>
        {!open && current && <span className="clip plan-pin-now">{current.text}</span>}
        <ChevronDown size={13} className="th-turn" />
      </button>
      {open && (
        <ol className="plan-pin-list">
          {items.map((x) => {
            const Icon = MARK[x.state];
            return (
              <li key={x.id} className={`is-${x.state}`}>
                <Icon size={14} aria-label={WORD[x.state]} />
                <span>{x.text}</span>
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
