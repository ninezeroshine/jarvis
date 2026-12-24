// Вкладки ведущих: Джарвис и помощники рядом в одном окне, «+» и окно нового помощника, закрытие помощника.
// Список, состояние и отказы — от ядра (lib/leads.ts); правил, кто что может, здесь нет.
import { AnimatePresence, motion } from "motion/react";
import { ArrowRightLeft, Cpu, FolderKanban, Loader2, Mail, OctagonX, Plus, ShieldHalf, ShieldOff, UserPlus, UserX, X } from "lucide-react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { LeadView, ProjectSummary } from "../lib/types.ts";
import { EFFORT_COST, effortMenu, modelBadge, setUi, shortModelLabel, useModels, useUi } from "../lib/control.ts";
import { MARK_LABEL, SENIOR, closeLead, createLead, errorField, leadProjects, leadProjectsText, setActiveLead, tabMark, updateLead, useLeads, useSeen, type TabMark } from "../lib/leads.ts";
import { leadHref } from "../lib/derive.ts";
import { popOpen } from "../lib/layers.ts";
import { go, useRoute } from "../lib/router.ts";
import { useMainTitle, useRoleStart } from "../lib/rolestart.ts";
import { announce, useStore } from "../lib/store.ts";
import { Segmented, SelectMenu, ease, springSnap } from "./primitives.tsx";
import { listed, mainRef, pickNow, type OwnPick } from "../lib/tierpick.ts";
import { RouteLine } from "./Fallbacks.tsx";
import { ModelsWait, StartNote, TierPick, hasTierRefs } from "./ModelPick.tsx";

const DOT: Record<TabMark, string> = { error: "dot-coral", waiting: "dot-amber", working: "dot-lime is-live", done: "dot-lime", quiet: "" };

/** Непрочитанные письма — словами: «2 непрочитанных письма». */
const lettersText = (n: number) => `${n} ${n === 1 ? "непрочитанное письмо" : n < 5 ? "непрочитанных письма" : "непрочитанных писем"}`;

/** Подсказка вкладки: состояние словами и чего ждёт, без текста команды; письма — отдельной строкой впереди. */
function tabTip(l: LeadView, mark: TabMark): string {
  const tip = stateTip(l, mark);
  const level = l.access === "turbo" ? "Уровень «Турбо»: исполнители идут без карточек. " : l.access === "auto" ? "Уровень «Авто»: карточки только на опасное. " : "";
  return `${level}${l.unread ? `${lettersText(l.unread)} — прочтёт со своим ходом или по «Разобрать сейчас». ` : ""}${tip}`;
}

/** Вкладке не на чем идти: программа её модели выключена, а годного резерва нет. */
const stuck = (l: LeadView) => l.route?.model === null;

function stateTip(l: LeadView, mark: TabMark): string {
  const w = l.workers.working + l.workers.queued;
  if (mark === "waiting") return l.waitingFor ? `Ждёт тебя: ${l.waitingFor}` : "Ждёт твоего решения";
  if (mark === "working") return w ? `Работает · исполнителей: ${w}${l.workers.queued ? `, ждут старта ${l.workers.queued}` : ""}` : "Работает";
  if (mark === "error") return "Разговор остановился с ошибкой — открой вкладку";
  if (stuck(l)) return `Не пойдёт: ${l.route!.why}`;
  if (mark === "done") return "Закончил ход — ответ ещё не прочитан";
  return l.senior ? "Джарвис — старший: общие настройки, обход и уборка памяти" : "Тихо";
}

/**
 * Вкладки не помещаются (узкая боковая панель, десяток помощников), а полоса прокрутки у списка скрыта: край, за которым
 * есть ещё вкладки, гаснет маской (data-more), открытая вкладка прокручивается в видимую часть, а колесо мыши крутит
 * полосу вбок — иначе мышью без горизонтальной прокрутки до дальней вкладки не добраться.
 */
function useOverflowEdges(ref: RefObject<HTMLDivElement | null>, current: string, count: number) {
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const mark = () => {
      const left = el.scrollLeft > 1;
      const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
      el.dataset.more = left && right ? "both" : left ? "left" : right ? "right" : "";
    };
    // Вертикальное колесо — вбок, только пока полосе есть куда ехать: у края страница прокручивается как обычно
    const wheel = (e: WheelEvent) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
      const max = el.scrollWidth - el.clientWidth;
      if (max <= 0 || (e.deltaY < 0 && el.scrollLeft <= 0) || (e.deltaY > 0 && el.scrollLeft >= max - 1)) return;
      e.preventDefault();
      el.scrollLeft += e.deltaY;
    };
    el.querySelector<HTMLElement>(".lead-tab.is-on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    mark();
    el.addEventListener("scroll", mark, { passive: true });
    el.addEventListener("wheel", wheel, { passive: false });
    const ro = new ResizeObserver(mark);
    ro.observe(el);
    return () => (el.removeEventListener("scroll", mark), el.removeEventListener("wheel", wheel), ro.disconnect());
  }, [ref, current, count]);
}

/**
 * Полоса вкладок. Без помощников не рисуется: экран Джарвиса остаётся прежним, «+» тогда живёт в шапке разговора.
 * current — открытая вкладка (она непрочитанной не бывает); onPick — что делает выбор (на главной — адрес, в панели — смена ведущего).
 */
export function LeadTabs({ current, onPick, compact }: { current: string; onPick: (id: string) => void; compact?: boolean }) {
  const leads = useLeads();
  const seen = useSeen();
  const id = useId();
  const list = useRef<HTMLDivElement>(null);
  useOverflowEdges(list, current, leads.length);
  if (leads.length < 2) return null;
  return (
    <div className={`lead-tabs ${compact ? "is-compact" : ""}`} role="tablist" aria-label="Джарвис и помощники">
      <div className="lead-tabs-list" ref={list}>
        {leads.map((l) => {
          const on = l.id === current;
          const mark = tabMark(l, seen[l.id], on);
          return (
            <button
              key={l.id}
              type="button"
              role="tab"
              aria-selected={on}
              className={`lead-tab ${on ? "is-on" : ""}`}
              onClick={() => !on && onPick(l.id)}
              aria-label={`${l.name} — ${MARK_LABEL[mark]}${stuck(l) ? ", не на чем работать" : ""}${l.access === "turbo" ? ", уровень Турбо" : l.access === "auto" ? ", уровень Авто" : ""}${l.unread ? `, ${lettersText(l.unread)}` : ""}`}
              data-tip-below
              data-tip={tabTip(l, mark)}
            >
              {on && <motion.span layoutId={`lead-tab-${id}`} className="lead-tab-pill" transition={springSnap} />}
              <span className="lead-tab-in">
                <span className={`dot ${DOT[mark]}`} aria-hidden />
                <span className="lead-tab-name">{l.name}</span>
                {/* Уровень выше Обычного — значком у имени: вкладка без карточек видна, даже когда открыта другая */}
                {l.access === "turbo" && <ShieldOff size={12} className="lead-tab-access is-turbo" aria-hidden />}
                {l.access === "auto" && <ShieldHalf size={12} className="lead-tab-access" aria-hidden />}
                {stuck(l) && <OctagonX size={12} className="lead-tab-access is-stuck" aria-hidden />}
                {l.unread > 0 && <Mail size={12} className="lead-tab-mail" aria-hidden />}
              </span>
            </button>
          );
        })}
      </div>
      <NewLeadButton />
    </div>
  );
}

export function NewLeadButton({ label }: { label?: boolean }) {
  return (
    <button
      type="button"
      className={`btn btn-ghost ${label ? "btn-sm" : "btn-icon"} lead-add`}
      onClick={() => setUi({ newLead: true })}
      aria-label="Новый помощник"
      data-tip-below
      data-tip-end
      data-tip="Завести помощника: свой разговор, своя модель и свои исполнители. На рабочей модели свой лимит старшей не тратит"
    >
      {label ? (
        <>
          <UserPlus size={14} /> Помощник
        </>
      ) : (
        <Plus />
      )}
    </button>
  );
}

/**
 * Строка маршрута вкладки. Модель помощника сама не откроется (программу выключили, сброс квоты ни при чём) — рядом
 * кнопка «Перевести на основную»: рабочий уровень основной программы, остальное в профиле как было. Джарвису кнопка не
 * нужна: его роль на «авто» и так идёт на основной. Списка моделей ещё нет — нет и кнопки: какая модель основная, неизвестно.
 */
export function LeadRoute({ lead, className }: { lead: LeadView | null | undefined; className?: string }) {
  const models = useModels();
  const main = useMainTitle();
  const [busy, setBusy] = useState(false);
  const route = lead?.route;
  const target = lead && !lead.senior && route?.why && !route.until && !route.waiting ? mainRef(models.filter((m) => !m.leadWhy && m.value !== "default"), main) : "";
  const to = models.find((m) => m.value === target);
  if (!lead || !to || target === lead.model) return <RouteLine route={route} className={className} />;
  const move = async () => {
    setBusy(true);
    const saved = await updateLead(lead.id, { model: target });
    setBusy(false);
    if (saved) announce({ tone: "lime", title: `Помощник ${saved.name}: ${to.label}`, detail: "Следующий ход пойдёт на ней. Разговор другой программы начнётся заново, с выжимкой прежнего" });
  };
  return (
    <div className={`lead-route ${className ?? ""}`}>
      <RouteLine route={route} />
      <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void move()} data-tip={`Модель помощника станет «${to.label}»`}>
        {busy ? <Loader2 className="spin" /> : <ArrowRightLeft />} Перевести на основную
      </button>
    </div>
  );
}

// ---------- окно нового помощника ----------

type FieldKey = "name" | "model" | "effort" | "project" | "form";
const NONE_P: ProjectSummary[] = [];

export function NewLeadDialog() {
  const open = useUi((s) => s.newLead);
  const models = useModels();
  const projects = useStore((s) => s.snap?.projects) ?? NONE_P;
  const route = useRoute();
  // Помощником может быть только модель без причины недоступности от ядра (leadWhy); остальные работают только исполнителями
  const own = useMemo(() => models.filter((m) => !m.leadWhy && m.value !== "default"), [models]);
  const ready = listed(models);
  // В переключателе — уровни и программа (ui/ModelPick.tsx), остальные модели — в меню рядом; ядро без уровней — первые четыре модели
  const tiered = hasTierRefs(own);
  const quick = useMemo(() => (tiered ? [] : own.slice(0, 4)), [own, tiered]);
  // Почему остальные модели помощнику не годятся — словами ядра, по разу на причину
  const others = useMemo(() => [...new Set(models.flatMap((m) => (m.leadWhy ? [m.leadWhy] : [])))], [models]);
  const [name, setName] = useState("");
  // Модель и мышление — из роли «Новый помощник», пока владелец не выбрал здесь сам
  const start = useRoleStart("helper", own);
  const [picked, setPicked] = useState<OwnPick>({});
  const { model, effort } = pickNow(own, start, picked);
  const setModel = (v: string) => (setPicked((o) => ({ ...o, model: v })), err?.field === "model" && setErr(null));
  const setEffort = (v: string) => (setPicked((o) => ({ ...o, effort: v })), err?.field === "effort" && setErr(null));
  // Свой недельный лимит выбранной модели — по ответу ядра, не по имени
  const cur = own.find((m) => m.value === model);
  const chosenLimit = cur?.paid ? undefined : cur?.ownLimit;
  // Про нетронутый лимит старшей модели говорим только там, где он есть у этой же программы
  const spares = own.some((m) => m.ownLimit && m.group === cur?.group) ? ", свой лимит старшей модели не трогает" : "";
  const [projectIds, setProjectIds] = useState<string[]>([]);
  const [about, setAbout] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<{ field: FieldKey; text: string } | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const close = () => !busy && setUi({ newLead: false });

  // Набранное переживает закрытие окна (клик мимо, Esc); чистый лист — после того как помощник заведён
  useEffect(() => {
    if (open) setErr(null);
  }, [open]);
  // «Подожди список моделей» снимается, когда он пришёл
  useEffect(() => {
    if (ready) setErr((e) => (e?.field === "model" ? null : e));
  }, [ready]);
  // Esc слушается на окне, а не на диалоге: на время запроса кнопка выключена и теряет фокус, и после отказа ядра
  // клавиша иначе уходила бы мимо окна.
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && !popOpen() && close();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, busy]); // eslint-disable-line react-hooks/exhaustive-deps

  const levels = effortMenu(model, models);
  const levelHint = levels.find((l) => l.value === effort)?.hint ?? "";
  const pickable = useMemo(() => projects.filter((p) => p.kind !== "group" && p.status !== "archived"), [projects]);
  const chosen = leadProjects({ projectIds }, projects).map((p) => p.name);
  const trimmed = name.trim();
  const fieldErr = (f: FieldKey) => (err?.field === f ? err.text : null);

  const submit = async () => {
    if (busy) return;
    if (trimmed.length < 2 || trimmed.length > 24) {
      setErr({ field: "name", text: "Имя помощника — от 2 до 24 знаков" });
      nameRef.current?.focus();
      return;
    }
    if (!model) return setErr({ field: "model", text: ready ? "Выбери модель" : "Подожди список моделей: без него помощника не на чем завести" });
    setBusy(true);
    setErr(null);
    try {
      // Отсылаются только проекты, которые ещё есть в списке: исчезнувший за время открытого окна — не повод для отказа
      const ids = projectIds.filter((id) => projects.some((p) => p.id === id));
      const lead = await createLead({ name: trimmed, model, effort, projectIds: ids, ...(about.trim() ? { about: about.trim() } : {}) });
      setUi({ newLead: false });
      setName("");
      setAbout("");
      setProjectIds([]);
      setPicked({});
      setActiveLead(lead.id);
      if (route.name === "jarvis") go(leadHref(lead.id));
      else setUi({ drawer: true });
      announce({ tone: "lime", title: `Помощник ${lead.name} заведён`, detail: "Вкладка рядом с Джарвисом — пиши ему задачу" });
    } catch (e) {
      const text = (e as Error).message || "Ядро не ответило";
      const field = errorField(text);
      setErr({ field, text });
      if (field === "name") requestAnimationFrame(() => nameRef.current?.focus());
    } finally {
      setBusy(false);
    }
  };

  return (
    <AnimatePresence>
      {open && (
        <motion.div className="modal-back" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} onMouseDown={close}>
          <motion.div
            className="modal lead-modal"
            role="dialog"
            aria-label="Новый помощник"
            initial={{ opacity: 0, y: 14, scale: 0.985, filter: "blur(8px)" }}
            animate={{ opacity: 1, y: 0, scale: 1, filter: "blur(0px)" }}
            exit={{ opacity: 0, y: 8, scale: 0.99, filter: "blur(4px)" }}
            transition={{ duration: 0.28, ease }}
            onMouseDown={(e) => e.stopPropagation()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) void submit();
            }}
          >
            <header className="modal-head">
              <div>
                <h2>Новый помощник</h2>
                <p className="faint">Свой разговор, своя модель и свои исполнители — вкладкой рядом с Джарвисом. Память общая: задачи, заметки проектов, журнал.</p>
              </div>
              <button className="btn btn-ghost btn-icon" onClick={close} aria-label="Закрыть">
                <X />
              </button>
            </header>

            <section className="field">
              <label htmlFor="lead-name">Имя</label>
              <input
                id="lead-name"
                ref={nameRef}
                className={`kinput ${fieldErr("name") ? "is-bad" : ""}`}
                value={name}
                maxLength={24}
                autoFocus
                placeholder="Например: Редактор"
                aria-invalid={!!fieldErr("name")}
                aria-describedby="lead-name-hint"
                onChange={(e) => (setName(e.target.value), err?.field === "name" && setErr(null))}
                onKeyDown={(e) => e.key === "Enter" && void submit()}
              />
              <FieldNote id="lead-name-hint" error={fieldErr("name")} hint="От 2 до 24 знаков. Имя видно на вкладке, в «От тебя» и в подписях карточек." />
            </section>

            <section className="field">
              <label>Модель</label>
              {!ready ? (
                <ModelsWait />
              ) : own.length ? (
                <div className="model-pick-row">
                  {tiered ? (
                    <TierPick models={own} value={model} onChange={setModel} />
                  ) : (
                    <Segmented value={model} onChange={setModel} items={quick.map((m) => ({ value: m.value, label: shortModelLabel(m) }))} ariaLabel="Модель помощника" />
                  )}
                  {(tiered || own.length > quick.length) && (
                    <SelectMenu
                      value={model}
                      onChange={setModel}
                      icon={<Cpu size={13} />}
                      ariaLabel="Все модели помощника"
                      align="right"
                      width={296}
                      options={own.map((m) => ({ value: m.value, label: m.label, hint: m.hint, badge: modelBadge(m) }))}
                    />
                  )}
                </div>
              ) : (
                <p className="field-hint faint">Ни одна из включённых программ не ведёт разговор помощника.</p>
              )}
              <FieldNote
                error={fieldErr("model")}
                hint={[
                  cur?.hint,
                  chosenLimit ? `Тратит свой лимит ${chosenLimit} — тот же, что у консультантов исполнителей` : cur?.spend && `Тратит ${cur.spend}${spares}`,
                  ...others,
                ]
                  .filter(Boolean)
                  .join(". ")}
              />
              <StartNote from={start.from} changed={picked.model !== undefined || picked.effort !== undefined} onReset={() => setPicked({})} />
            </section>

            {model && (
              <section className="field">
                <label>Мышление</label>
                {levels.length > 1 ? <Segmented value={effort} onChange={setEffort} items={levels.map((l) => ({ value: l.value, label: l.label }))} ariaLabel="Уровень мышления помощника" /> : <p className="field-hint faint">У этой модели уровней мышления нет.</p>}
                <FieldNote error={fieldErr("effort")} hint={`${levelHint.charAt(0).toUpperCase() + levelHint.slice(1)}. ${EFFORT_COST}`} />
              </section>
            )}

            <section className="field">
              <label>Проекты — по желанию</label>
              <SelectMenu
                values={projectIds}
                onValues={(v) => (setProjectIds(v), err?.field === "project" && setErr(null))}
                label={leadProjectsText(chosen)}
                icon={<FolderKanban size={13} />}
                ariaLabel="Проекты помощника"
                size="md"
                width={340}
                options={pickable.map((p) => ({ value: p.id, label: p.name, hint: p.brief?.now ?? p.where ?? p.about ?? undefined }))}
                footer={<span className="faint">Отметь один или несколько. Ничего не отмечено — свободный помощник.</span>}
              />
              <FieldNote
                error={fieldErr("project")}
                hint={chosen.length ? `Стартует с карт и заметок: ${chosen.join(", ")}. В другие проекты ходит по задаче.` : "Без проектов — свободный: видит все проекты, как Джарвис."}
              />
            </section>

            <section className="field">
              <label htmlFor="lead-about">О зоне — коротко</label>
              <textarea id="lead-about" rows={3} maxLength={600} value={about} onChange={(e) => setAbout(e.target.value)} placeholder="Например: веди тексты и рассылки магазина; правки на сайте делегируй исполнителям." />
              <p className="field-hint faint lead-count">
                <span>Приписка к общим правилам Джарвиса: чем занимается и как себя вести.</span>
                <span className="num">{about.length}/600</span>
              </p>
            </section>

            <AnimatePresence initial={false}>
              {err?.field === "form" && (
                <motion.p className="lead-form-err" role="alert" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: 4 }} transition={{ duration: 0.2, ease }}>
                  {err.text}
                </motion.p>
              )}
            </AnimatePresence>

            <footer className="modal-foot">
              <span className="faint">Сообщения Джарвису сами не уходят · Ctrl+Enter — завести</span>
              <button className="btn btn-primary" disabled={busy || !model} onClick={() => void submit()}>
                {busy ? <Loader2 className="spin" /> : <UserPlus />} Завести
              </button>
            </footer>
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}

/** Строка под полем: отказ ядра коралловым на месте подсказки, иначе тихая подсказка. */
function FieldNote({ id, error, hint }: { id?: string; error: string | null; hint: string }) {
  return (
    <p id={id} className={`field-hint ${error ? "coral" : "faint"}`} role={error ? "alert" : undefined}>
      {error ?? hint}
    </p>
  );
}

// ---------- проекты и зона помощника в шапке вкладки ----------

/**
 * Проекты помощника и приписка о зоне — одним меню в шапке его вкладки: пункты — проекты (несколько), подвал — приписка.
 * Сохраняется при закрытии меню одним запросом (каждое сохранение кладёт строку в разговор помощника); отказ ядра —
 * тост со словами ядра, выбор возвращается к снимку.
 */
export function LeadZone({ lead }: { lead: LeadView }) {
  const projects = useStore((s) => s.snap?.projects) ?? NONE_P;
  const pickable = useMemo(() => projects.filter((p) => p.kind !== "group" && (p.status !== "archived" || lead.projectIds?.includes(p.id))), [projects, lead.projectIds]);
  // Черновик — то, что в снимке, без исчезнувших проектов; снимок поменялся (ответ ядра, другая вкладка) — черновик за ним
  const known = (ids: readonly string[] | undefined) => leadProjects({ projectIds: [...(ids ?? [])] }, projects).map((p) => p.id);
  const snapKey = `${(lead.projectIds ?? []).join("\n")}\u0000${lead.about}`;
  const [ids, setIds] = useState<string[]>(() => known(lead.projectIds));
  const [about, setAbout] = useState(lead.about);
  useEffect(() => {
    setIds(known(lead.projectIds));
    setAbout(lead.about);
  }, [lead.id, snapKey]); // eslint-disable-line react-hooks/exhaustive-deps
  const names = leadProjects({ projectIds: ids }, projects).map((p) => p.name);

  const save = async () => {
    const nextAbout = about.trim();
    const same = ids.join("\n") === known(lead.projectIds).join("\n") && nextAbout === lead.about;
    if (same) return setAbout(lead.about);
    const saved = await updateLead(lead.id, { projectIds: ids, about: nextAbout });
    if (!saved) {
      setIds(known(lead.projectIds));
      setAbout(lead.about);
      return;
    }
    const got = leadProjects(saved, projects).map((p) => p.name);
    announce({ tone: "lime", title: `Проекты помощника ${saved.name}: ${got.length ? got.join(", ") : "свободный"}`, detail: "Узнает со следующим сообщением" });
  };

  return (
    <SelectMenu
      values={ids}
      onValues={setIds}
      onClose={() => void save()}
      label={leadProjectsText(names)}
      icon={<FolderKanban size={13} />}
      ariaLabel={`Проекты и зона помощника ${lead.name}`}
      tip="Проекты помощника: с их карт он начинает, в другие ходит по задаче. Сохранится, когда закроешь меню"
      align="right"
      width={340}
      className="lead-zone"
      options={pickable.map((p) => ({ value: p.id, label: p.name, hint: p.brief?.now ?? p.where ?? p.about ?? undefined }))}
      footer={
        <label className="lead-zone-about">
          <span className="faint">О зоне — приписка к правилам помощника</span>
          <textarea rows={3} maxLength={600} value={about} onChange={(e) => setAbout(e.target.value)} placeholder="Например: веди тексты и рассылки магазина; правки на сайте делегируй исполнителям." />
          <span className="faint lead-count">
            <span>{ids.length ? `Отмечено: ${ids.length}. Снимешь все — свободный помощник` : "Ничего не отмечено — свободный помощник"}</span>
            <span className="num">{about.length}/600</span>
          </span>
        </label>
      }
    />
  );
}

// ---------- закрытие помощника ----------

/**
 * Закрытие в два нажатия: первое спрашивает с последствием, второе закрывает. Если у помощника работают исполнители или
 * открыты карточки, ядро отвечает подтверждением со своим последствием — тогда третье нажатие «Всё равно закрыть».
 */
export function CloseLead({ lead }: { lead: LeadView }) {
  const route = useRoute();
  const [step, setStep] = useState<"idle" | "ask" | "force">("idle");
  const [why, setWhy] = useState("");
  const [busy, setBusy] = useState(false);
  const box = useRef<HTMLSpanElement>(null);

  // Любой клик мимо и Esc отменяют вопрос
  useEffect(() => {
    if (step === "idle") return;
    const off = (e: Event) => {
      if (e instanceof KeyboardEvent ? e.key === "Escape" : !box.current?.contains(e.target as Node)) setStep("idle");
    };
    window.addEventListener("mousedown", off);
    window.addEventListener("keydown", off);
    return () => (window.removeEventListener("mousedown", off), window.removeEventListener("keydown", off));
  }, [step]);

  const run = async (force: boolean) => {
    setBusy(true);
    try {
      await closeLead(lead.id, force);
      setActiveLead(SENIOR);
      if (route.name === "jarvis") go("#/");
      announce({ tone: "plain", title: `Помощник ${lead.name} закрыт`, detail: "Его разговор остался в истории сессий" });
    } catch (e) {
      const err = e as Error & { confirm?: boolean };
      if (err.confirm && !force) {
        setWhy(err.message);
        setStep("force");
      } else {
        setStep("idle");
        announce({ tone: "coral", title: "Помощник не закрыт", detail: err.message });
      }
    } finally {
      setBusy(false);
    }
  };

  return (
    <span ref={box} className="lead-close">
      <AnimatePresence mode="popLayout" initial={false}>
        {step === "idle" ? (
          <motion.button
            key="idle"
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={() => setStep("ask")}
            aria-label={`Закрыть помощника ${lead.name}`}
            data-tip-below
            data-tip-end
            data-tip="Закрыть помощника: вкладка уйдёт, разговор останется в истории"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.16, ease }}
          >
            <UserX />
          </motion.button>
        ) : (
          <motion.button
            key={step}
            type="button"
            className="lead-close-ask"
            disabled={busy}
            onClick={() => void run(step === "force")}
            initial={{ opacity: 0, scale: 0.97 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: 0.97 }}
            transition={{ duration: 0.16, ease }}
            data-tip-below
            data-tip-end
            // на подтверждении последствие уже стоит строкой под кнопкой: подсказка с тем же текстом легла бы поверх неё
            data-tip={step === "force" ? undefined : "Вкладка уйдёт, разговор останется в истории сессий. Esc — отмена"}
          >
            {busy ? <Loader2 size={12} className="spin" /> : <UserX size={12} />}
            {step === "force" ? "Всё равно закрыть" : "Закрыть? Нажми ещё раз"}
          </motion.button>
        )}
      </AnimatePresence>
      {step === "force" && (
        <span className="lead-close-why coral" role="alert">
          {why}
        </span>
      )}
    </span>
  );
}

// ---------- память прокрутки ----------

/** Где стояла лента каждого ведущего: null — внизу (лента сама прилипнет к последнему). */
const scrollMem = new Map<string, number | null>();

/**
 * Переключение вкладок возвращает ленту туда, где её оставили. Место пишется на каждую прокрутку (а не при уходе: к моменту
 * размонтирования высота уже другая), восстанавливается один раз, когда лента впервые показана, — после того как лента
 * прилипла к низу (эффект родителя идёт после эффекта RunThread).
 */
export function useScrollMemory(key: string, box: RefObject<HTMLElement | null>, ready: boolean) {
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const on = () => scrollMem.set(key, el.scrollHeight - el.scrollTop - el.clientHeight < 80 ? null : el.scrollTop);
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  }, [key, box]);
  const restored = useRef<string | null>(null);
  useLayoutEffect(() => {
    // Вкладка без ленты (Джарвис до первой реплики) тоже уводит с прежней: иначе возврат на неё место не вернёт
    if (!ready) {
      if (restored.current !== key) restored.current = null;
      return;
    }
    if (restored.current === key) return;
    restored.current = key;
    const top = scrollMem.get(key);
    if (top != null && box.current) box.current.scrollTop = top;
  }, [ready, key, box]);
}
