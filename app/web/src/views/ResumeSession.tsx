// «Продолжить здесь»: разговор из истории идёт дальше запуском панели. Кнопка на странице сессии, окно с ценой до клика и
// блок «откуда продолжено» на странице запуска. Продолжается копия: файл исходной сессии ядро не трогает (core/resume.ts).
import { AnimatePresence, motion } from "motion/react";
import { GitFork, Loader2, Play, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { Item, Page, ResumeView, RunItem, RunView } from "../lib/types.ts";
import { resumeSession, setUi, useModels, useUi } from "../lib/control.ts";
import { dayMonth, hhmm, num, tok } from "../lib/format.ts";
import { popOpen } from "../lib/layers.ts";
import { knownPast, pastItems } from "../lib/past.ts";
import { atDesk } from "../lib/phone.ts";
import { go, href } from "../lib/router.ts";
import { useStore } from "../lib/store.ts";
import { ATTACH_HINT, Composer, type ComposerHandle, type ComposerMessage } from "../ui/Composer.tsx";
import { LaunchFields, spendWords, useLaunchPick } from "../ui/LaunchPick.tsx";
import { LoadError, ease, useJson } from "../ui/primitives.tsx";
import { WordChip } from "../ui/UltraCode.tsx";

/** Место кнопки в шапке страницы сессии: кнопка, ссылка в запуск, которому сессия принадлежит, или причина, почему нельзя. */
export function ResumeButton({ id, version }: { id: string; version: number }) {
  const { data, error } = useJson<ResumeView>(`/api/sessions/${id}/resume?v=${version}`);
  if (data && !data.can)
    return data.runId ? (
      <a className="btn btn-primary" href={href.run(data.runId)}>
        <Play /> Открыть запуск
      </a>
    ) : (
      <p className="resume-why faint">{data.why}</p>
    );
  return (
    <button type="button" className="btn btn-primary" disabled={!data && !error} onClick={() => setUi({ resume: { sessionId: id } })}>
      <Play /> Продолжить здесь
    </button>
  );
}

/** Окно продолжения: одно на панель (App.tsx), открывают кнопка страницы сессии и меню реплики. */
export function ResumeDialog() {
  const from = useUi((s) => s.resume);
  const live = useStore((s) => !!from && !!s.snap?.live.some((l) => l.sessionId === from.sessionId));
  const [busy, setBusy] = useState(false);
  const close = () => setUi({ resume: null });
  // Пока ядро отвечает на запуск, окно не закрывается — как у новой сессии
  const dismiss = () => !busy && close();
  useEffect(() => {
    if (!from) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !popOpen() && dismiss();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [from, busy]); // eslint-disable-line react-hooks/exhaustive-deps
  const title = from?.at ? "Ветка от этой реплики" : "Продолжить сессию";
  return (
    <AnimatePresence>
      {from && (
        <motion.div className="modal-back" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} onMouseDown={dismiss}>
          <motion.div
            className="modal"
            role="dialog"
            aria-modal="true"
            aria-label={title}
            initial={{ opacity: 0, y: 14, scale: 0.985 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 8, scale: 0.99 }}
            transition={{ duration: 0.28, ease }}
            onMouseDown={(e) => e.stopPropagation()}
          >
            <header className="modal-head">
              <div>
                <h2>{title}</h2>
                <p className="faint">
                  {from.at ? `Агент помнит разговор до этой реплики${from.t ? ` (${dayMonth(from.t)}, ${hhmm(from.t)})` : ""} и не знает, что было после.` : "Агент помнит весь разговор и отвечает уже в панели."}{" "}
                  Исходная сессия останется как была.
                  {from.at && " Папка у обоих запусков общая. Файлы не откатятся."}
                </p>
              </div>
              <button type="button" className="btn btn-ghost btn-icon" onClick={dismiss} aria-label="Закрыть">
                <X />
              </button>
            </header>
            <ResumeBody id={from.sessionId} at={from.at} live={live} busy={busy} setBusy={setBusy} onClose={close} />
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

function ResumeBody({ id, at, live, busy, setBusy, onClose }: { id: string; at?: string; live: boolean; busy: boolean; setBusy: (v: boolean) => void; onClose: () => void }) {
  const { data, error, reload } = useJson<ResumeView>(`/api/sessions/${id}/resume${at ? `?at=${encodeURIComponent(at)}` : ""}`);
  const all = useModels();
  const view = data?.can ? data : null;
  // Разговор поднимет только программа, которая его вела: чужих моделей в выборе нет
  const models = useMemo(() => (view ? all.filter((m) => m.group === view.program) : []), [all, view?.program]);
  const [draft, setDraft] = useState({ text: "", ready: false });
  const pick = useLaunchPick(models, { on: !!view, mode: "auto", resumes: view?.tokens ?? 0, text: draft.text });
  const composer = useRef<ComposerHandle>(null);

  if (error && !data) return <LoadError title="Не удалось проверить сессию" error={error} onRetry={reload} />;
  if (!data) return <div className="skel" style={{ height: 220 }} role="status" aria-label="Проверяю сессию" />;
  if (!view)
    return (
      <div className="empty" role="status">
        <b>Продолжить не получится</b>
        {data.can ? null : data.why}
      </div>
    );

  const launch = async (m: ComposerMessage): Promise<boolean> => {
    setBusy(true);
    const r = await resumeSession({ sessionId: id, ...(at ? { at } : {}), task: m.text, model: pick.model, effort: pick.effort, modes: pick.modes, turn: pick.turn, mode: pick.mode, attachments: m.attachments, fallbacks: pick.fallbacks });
    setBusy(false);
    if (!r?.runId) return false;
    onClose();
    go(href.run(r.runId));
    return true;
  };
  const squeezed = view.compactAt !== null && view.tokens !== null && view.tokens > view.compactAt;
  return (
    <>
      <ul className="resume-facts">
        <li>
          {view.tokens === null ? (
            "Разговор недавно сжат: первый ход перечитает его выжимку, точного размера пока нет."
          ) : (
            <>
              Первый ход перечитает разговор: около <b className="num">{tok(view.tokens)}</b> токенов из лимита.
            </>
          )}
          {squeezed && ` Это больше порога сжатия (${tok(view.compactAt!)}): агент сначала сожмёт разговор в выжимку и часть подробностей забудет.`}
        </li>
        <li>
          Папка: <span className="mono">{view.cwd}</span>
        </li>
        {view.moved && <li className="amber">{view.moved}</li>}
        {live && (
          <li className="amber" role="status">
            Эта сессия сейчас открыта в десктопе или терминале. Получится второй агент в той же папке: не давай им править одни файлы одновременно.
          </li>
        )}
      </ul>
      <section className="field">
        <label>Сообщение</label>
        <Composer
          ref={composer}
          draftKey={`resume:${id}${at ? `:${at}` : ""}`}
          suggest={`session=${id}&model=${encodeURIComponent(pick.model)}`}
          rows={4}
          maxHeight={320}
          dropZone=".modal"
          placeholder="Что делать дальше"
          hint={ATTACH_HINT}
          autoFocus
          submitOn="ctrl-enter"
          clearOn="success"
          hideSend
          canSubmit={pick.ready && !busy}
          onSubmit={launch}
          onState={(s) => setDraft({ text: s.text, ready: s.ready })}
        />
        <WordChip word={pick.word} onToggle={pick.toggleWord} />
      </section>
      <LaunchFields models={models} pick={pick} />
      <footer className="modal-foot">
        <span className="faint">{pick.ready ? `Тратит ${spendWords(pick.picked)}${atDesk(" · Ctrl+Enter — продолжить")}` : "Кнопка откроется, когда придёт список моделей"}</span>
        <button type="button" className="btn btn-primary" disabled={!draft.text.trim() || !draft.ready || !pick.ready || busy} onClick={() => composer.current?.submit()}>
          {busy ? <Loader2 className="spin" /> : at ? <GitFork /> : <Play />} {at ? "Начать ветку" : "Продолжить"}
        </button>
      </footer>
    </>
  );
}

const NO_ITEMS: RunItem[] = [];

/**
 * Прошлый разговор продолженного запуска: items встают в начало его ленты и показываются ею же, head — строка над лентой:
 * откуда продолжено, раньше, весь разговор.
 */
export function usePast(origin: RunView["origin"]): { items: RunItem[]; head: ReactNode } {
  const base = origin ? `/api/sessions/${origin.sessionId}/items?limit=120` : "";
  const { data, error, reload } = useJson<Page>(origin ? `${base}&around=${origin.t}` : null);
  const [older, setOlder] = useState<{ from: number; items: Item[] } | null>(null);
  const [state, setState] = useState<"" | "busy" | "error">("");
  const key = origin ? `${origin.sessionId}\n${origin.t}\n${origin.at ?? ""}` : "";
  const items = useMemo(() => (origin && data ? pastItems(knownPast([...(older?.items ?? []), ...data.items], origin)) : NO_ITEMS), [key, data, older]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!origin) return { items, head: null };
  const from = older?.from ?? data?.from ?? 0;
  const earlier = async () => {
    setState("busy");
    try {
      const r = await fetch(`${base}&before=${from}`);
      if (!r.ok) throw new Error();
      const p = (await r.json()) as Page;
      setOlder((cur) => ({ from: p.from, items: [...p.items, ...(cur?.items ?? [])] }));
      setState("");
    } catch {
      setState("error");
    }
  };
  const head = (
    <div className="run-origin">
      <p>
        <span className="faint">{origin.at ? "Ветка сессии" : "Продолжение сессии"}</span> «{origin.title}»{" "}
        <a href={href.session(origin.sessionId, origin.t)}>Весь прошлый разговор</a>
      </p>
      {error && !data && <LoadError title="Прошлый разговор не загрузился" error={error} onRetry={reload} />}
      {from > 0 && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => void earlier()} disabled={state === "busy"}>
          {state === "busy" ? "Загружаю…" : state === "error" ? "Ядро не ответило · повторить" : `Показать раньше · ещё ${num(from)}`}
        </button>
      )}
    </div>
  );
  return { items, head };
}
