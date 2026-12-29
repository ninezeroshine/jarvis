// Действия с помощником: окно нового, проекты и зона в шапке разговора, маршрут модели, закрытие, память прокрутки.
// Состояние и отказы — от ядра (lib/leads.ts); правил, кто что может, здесь нет. Сам список — ui/LeadList.tsx.
import { AnimatePresence, motion } from "motion/react";
import { ArrowRightLeft, Cpu, FolderKanban, Loader2, UserPlus, UserX, X } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { LeadView, ProjectSummary } from "../lib/types.ts";
import { modelBadge, setUi, shortModelLabel, useModels, useUi } from "../lib/control.ts";
import { SENIOR, closeLead, createLead, errorField, leadProjects, leadProjectsText, setActiveLead, showLead, updateLead } from "../lib/leads.ts";
import { popOpen } from "../lib/layers.ts";
import { atDesk } from "../lib/phone.ts";
import { placeMap } from "../lib/place.ts";
import { go, useRoute } from "../lib/router.ts";
import { useMainTitle, useRoleStart } from "../lib/rolestart.ts";
import { announce, useStore } from "../lib/store.ts";
import { Segmented, SelectMenu, ease } from "./primitives.tsx";
import { listed, mainRef, pickNow, type OwnPick } from "../lib/tierpick.ts";
import { RouteLine } from "./Fallbacks.tsx";
import { LevelPick } from "./ModeMenu.tsx";
import { ModelsWait, StartNote, TierPick, hasTierRefs } from "./ModelPick.tsx";

/** «Помощник» в шапке разговора, пока помощников нет; когда есть — «Новый помощник» стоит в списке (ui/LeadList.tsx). */
export function NewLeadButton() {
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      onClick={() => setUi({ newLead: true })}
      aria-label="Новый помощник"
      data-tip-below
      data-tip="Завести помощника: свой разговор, своя модель и свои исполнители. На рабочей модели свой лимит старшей не тратит"
    >
      <UserPlus size={14} /> Помощник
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
  // Отказ у поля, которое сейчас за краем окна, иначе не видно: кнопка всегда под рукой
  useEffect(() => {
    if (err) document.querySelector('.lead-modal [role="alert"]')?.scrollIntoView({ block: "nearest" });
  }, [err]);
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
      showLead(lead.id, route.name === "jarvis");
      announce({ tone: "lime", title: `Помощник ${lead.name} заведён`, detail: "Он в списке под Джарвисом — пиши ему задачу" });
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
                <p className="faint">Свой разговор, своя модель и свои исполнители — рядом с Джарвисом. Память общая: задачи, заметки проектов, журнал.</p>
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
              <FieldNote id="lead-name-hint" error={fieldErr("name")} hint="От 2 до 24 знаков. Имя видно в списке, в «От тебя» и в подписях карточек." />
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
                <LevelPick model={model} place="lead" value={effort} onChange={setEffort} ariaLabel="Уровень мышления помощника" error={fieldErr("effort")} />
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
              <span className="faint">Сообщения Джарвису сами не уходят{atDesk(" · Ctrl+Enter — завести")}</span>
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
const scrollMem = placeMap<number | null>("feeds");

/**
 * Переключение вкладок возвращает ленту туда, где её оставили. Место пишется на каждую прокрутку (а не при уходе: к моменту
 * размонтирования высота уже другая), восстанавливается один раз, когда лента впервые показана, — после того как лента
 * прилипла к низу (эффект родителя идёт после эффекта RunThread). back — возвращать ли место на этот раз.
 */
export function useScrollMemory(key: string, box: RefObject<HTMLElement | null>, ready: boolean, back = () => true) {
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const on = () => scrollMem.set(key, el.scrollHeight - el.scrollTop - el.clientHeight < 80 ? null : el.scrollTop);
    el.addEventListener("scroll", on, { passive: true });
    return () => el.removeEventListener("scroll", on);
  }, [key, box, ready]);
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
    if (top == null || !box.current || !back()) return;
    box.current.scrollTop = top;
    // Своё событие браузер пришлёт только к следующему кадру, и лента, ещё прилипшая к низу, успела бы утащить место с собой
    box.current.dispatchEvent(new Event("scroll"));
  }, [ready, key, box]); // eslint-disable-line react-hooks/exhaustive-deps
}
