// Выбор модели, мышления, резервов и режима запуска: один на окна «Новая сессия» и «Продолжить здесь». Правила выбора —
// lib/tierpick.ts, маршрут (на чём запуск пойдёт на деле) считает ядро.
import { Cpu } from "lucide-react";
import { typicalTokens } from "../../../core/engines/modes.ts";
import { useStore } from "../lib/store.ts";
import { useEffect, useState } from "react";
import type { Mode, ModelOption, RouteView } from "../lib/types.ts";
import { modelBadge, routeRun, shortModelLabel, useModeOptions } from "../lib/control.ts";
import { LongFields, useBudget } from "./LongJob.tsx";
import { useRoleStart } from "../lib/rolestart.ts";
import { listed, sessionPick, type OwnPick } from "../lib/tierpick.ts";
import { longLevel, wordStarts } from "../lib/modes.ts";
import { useFastStart } from "../lib/turn.ts";
import { FallbackMenu, RouteLine } from "./Fallbacks.tsx";
import { LevelPick } from "./ModeMenu.tsx";
import { ModelsWait, StartNote, TierPick, hasTierRefs } from "./ModelPick.tsx";
import { ULTRA, UltraSwitch, useUltraFits } from "./UltraCode.tsx";
import { Segmented, SelectMenu } from "./primitives.tsx";

/**
 * Состояние выбора. Режим, модель, мышление и резервы — из ролей «План» и «Работа», пока владелец не выбрал сам. on — окно
 * открыто; mode — режим, с которого начать (null — решает роль); resumes — токены разговора, который продолжают; text — что
 * набрано: слово ultracode в нём включает Ultra Code на первый ход.
 */
export function useLaunchPick(models: readonly ModelOption[], o: { on: boolean; mode?: Mode; browser?: boolean; resumes?: number; text?: string }) {
  const [asked, setMode] = useState<Mode | null>(o.mode ?? null);
  const [own, setOwn] = useState<OwnPick>({});
  const planned = useRoleStart("plan", models);
  const working = useRoleStart("work", models);
  const now = sessionPick(models, { plan: planned, work: working }, own, asked);
  const { model, mode, fallbacks } = now;
  // Ultra Code и «Быстро» владелец включает сам: быстрый расход сессия от роли не перенимает. Модель без них — запуск идёт без них
  const [ultra, setUltra] = useState(false);
  const fits = useUltraFits(model, "manual");
  const speed = useFastStart(model, "manual");
  const [plain, setPlain] = useState(false);
  const word = wordStarts(models.find((m) => m.value === model), "manual", o.text ?? "", ultra && fits ? [ULTRA] : []) ? { off: plain } : null;
  const budget = useBudget();
  const long = o.resumes === undefined && mode !== "plan";
  const isLong = longLevel(models.find(m => m.value === model), now.effort);
  // Что будет с запуском: модель старта и причина резерва — по ответу ядра. Спрашивается на каждую смену выбора: квоту и
  // пригодность резерва роли и режиму знает только оно. Ответ на устаревший запрос не ставится; отказ ядра — строка
  // маршрута пропадает, запуск ответит сам
  const [route, setRoute] = useState<RouteView | null>(null);
  const browser = o.browser === true;
  const routeKey = `${model}\n${mode}\n${browser}\n${fallbacks.join(",")}\n${o.resumes ?? ""}`;
  useEffect(() => {
    if (!o.on || !model) return setRoute(null);
    setRoute(null);
    let live = true;
    routeRun({ model, mode, browser, fallbacks, ...(o.resumes === undefined ? {} : { resumes: o.resumes }) }).then(
      (r) => live && setRoute(r),
      () => live && setRoute(null),
    );
    return () => void (live = false);
  }, [o.on, routeKey]); // eslint-disable-line react-hooks/exhaustive-deps
  return {
    ...now, budget, long, isLong, own, setOwn, setMode, route, ultra: ultra && fits, fits, setUltra, fast: speed.fast,
    /** Быстрый расход выбирают заново на каждую сессию. */
    resetModes: () => (setUltra(false), setPlain(false), speed.reset(), budget.reset()),
    /** Слово режима в тексте и снял ли его владелец (WordChip). */
    word, toggleWord: () => setPlain(!plain),
    /** Переключатели запуска и настройки первого хода для ядра. */
    modes: ultra && fits ? [ULTRA] : [],
    turn: !isLong && (speed.on || word?.off) ? { ...(speed.on ? { speed: "fast" } : {}), ...(word?.off ? { word: false } : {}) } : undefined,
    // До списка ядра выбирать не из чего: ни модель, ни режим, ни запуск
    ready: listed(models),
    picked: models.find((m) => m.value === model),
  };
}

export type LaunchPick = ReturnType<typeof useLaunchPick>;

/** Какой лимит потратит запуск — строка внизу окна. */
export const spendWords = (picked: ModelOption | undefined) => picked?.spend ?? (picked?.ownLimit ? `свой лимит ${picked.ownLimit}` : "общий недельный лимит");

/** Поля «Модель», «Мышление» и «Режим». from — своё пояснение, откуда взята модель, вместо слов роли. */
export function LaunchFields({ models, pick, from }: { models: readonly ModelOption[]; pick: LaunchPick; from?: string }) {
  const { model, mode, plan, start, effort, fallbacks, own, setOwn, setMode, route, ready, picked } = pick;
  const allModes = useModeOptions(model);
  const runs = useStore(s => s.snap?.runs);
  const typical = runs && route?.model && !route.waiting && !pick.turn && typicalTokens(runs, route.model, mode, effort, pick.modes, route.modelVersion);
  if (!ready)
    return (
      <section className="field">
        <label>Модель</label>
        <ModelsWait />
      </section>
    );
  const setModel = (v: string) => setOwn((o) => ({ ...o, model: v }));
  // Быстрые кнопки — по одной на уровень и, если уровень есть у нескольких программ, выбор программы рядом (ui/ModelPick.tsx);
  // «По умолчанию» и отдельные модели — в меню рядом. Ядро без уровней — первые четыре модели, как раньше
  const tiered = hasTierRefs(models);
  const quick = tiered ? [] : models.slice(0, 4);
  const modes = plan ? allModes : allModes.filter((m) => m.value !== "plan");
  return (
    <>
      <section className="field">
        <label>Модель</label>
        <div className="model-pick-row">
          {tiered ? <TierPick models={models} value={model} onChange={setModel} /> : <Segmented value={model} onChange={setModel} items={quick.map((m) => ({ value: m.value, label: shortModelLabel(m) }))} ariaLabel="Модель" />}
          {(tiered || models.length > quick.length) && (
            <SelectMenu
              value={model}
              onChange={setModel}
              icon={<Cpu size={13} />}
              ariaLabel="Все модели"
              align="right"
              width={296}
              options={models.map((m) => ({
                value: m.value,
                label: m.label,
                hint: m.hint,
                // модель, которая годится только исполнителю, подписана своей программой: у неё свой лимит и свои ограничения
                badge: m.leadWhy ? m.group : modelBadge(m),
              }))}
            />
          )}
        </div>
        <p className="field-hint faint">{picked?.hint}</p>
        <StartNote from={from ?? start.from} changed={own.model !== undefined || own.effort !== undefined || own.fallbacks !== undefined} onReset={() => setOwn({})} />
        <div className="ns-fallbacks">
          <FallbackMenu models={models} chosen={model} value={fallbacks} forLead={false} ariaLabel="Резервы запуска" live onSave={(v) => setOwn((o) => ({ ...o, fallbacks: v }))} />
          <span className="faint">{fallbacks.length ? "кончится квота выбранной — запуск стартует на первом подходящем" : "кончится квота выбранной — запуск не стартует до сброса"}</span>
        </div>
        <RouteLine route={route} waitWords="Не стартует до сброса" />
      </section>

      <section className="field">
        <label>Мышление</label>
        <LevelPick long={pick.long} model={model} place="manual" turn={pick.isLong ? undefined : pick.fast} value={effort} onChange={(v) => setOwn((o) => ({ ...o, effort: v }))} ariaLabel="Уровень мышления" />
        {pick.isLong && <LongFields {...pick.budget} />}
      </section>

      {/* Модели не положен — причина стоит в меню «ещё режимы», а поля нет */}
      {pick.fits && (
        <section className="field">
          <label>На весь запуск</label>
          <UltraSwitch model={model} place="manual" on={pick.ultra} onChange={pick.setUltra} />
        </section>
      )}

      <section className="field">
        <label>Режим</label>
        <Segmented value={mode} onChange={setMode} items={modes.map((m) => ({ value: m.value, label: m.label }))} ariaLabel="Режим запуска" />
        <p className="field-hint faint">{allModes.find((m) => m.value === mode)?.hint}</p>
        {typical && <p className="field-hint" role="status">Обычно на этой модели и уровне — {typical.tokens.toLocaleString("ru-RU")} токенов за запуск с учётом повторного чтения. Все проекты · медиана по {typical.count} запускам.</p>}
        {!plan && (
          <p className="field-hint faint" role="status">
            Режима «Сначала план» здесь нет: {picked?.group ?? "эта программа"} не умеет ждать утверждения плана и продолжать в той же сессии.
          </p>
        )}
      </section>
    </>
  );
}
