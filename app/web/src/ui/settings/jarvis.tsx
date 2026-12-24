// Модель, мышление и автономность ведущего: варианты меню и смена с уведомлением — для поля под разговором на главном
// экране и полоски в боковой панели. У Джарвиса модель, мышление и резервы — роль lead в общих настройках (та же строка,
// что в таблице «Кто на чём работает»), у помощника — в его профиле (/api/leads/:id).
import { Eye, RefreshCw, Shield, ShieldCheck, ShieldHalf, ShieldOff, Zap } from "lucide-react";
import { ACCESS, ACCESS_KEYS, type Access } from "../../../../core/access.ts";
import { useMemo, useState } from "react";
import type { AutonomyMode, LeadView, ModelOption, RolePick, Settings } from "../../lib/types.ts";
import { SENIOR, updateLead, useLeadRun } from "../../lib/leads.ts";
import { leadTalkMenu, movesTalk } from "../../lib/settings.ts";
import { goneOption } from "../../lib/tierpick.ts";
import { AUTONOMY_OPTIONS, EFFORT_COST, effortMenu, modelBadge, refreshModels, updateSettings, useModels } from "../../lib/control.ts";
import { announce, useStore } from "../../lib/store.ts";
import type { MenuOption } from "../primitives.tsx";
import { useNames } from "./names.ts";

type Saved = (s: Settings) => void;

const AUTONOMY_ICON: Record<AutonomyMode, typeof Zap> = { delegate: Zap, inspect: Eye, propose: ShieldCheck };
/** Пункты меню автономности с иконками. */
export const AUTONOMY_MENU = AUTONOMY_OPTIONS.map((o) => {
  const Icon = AUTONOMY_ICON[o.value];
  return { value: o.value, label: o.label, hint: o.hint, icon: <Icon size={13} /> };
});

const ACCESS_ICON: Record<Access, typeof Zap> = { normal: Shield, auto: ShieldHalf, turbo: ShieldOff };
/** Пункты меню уровня допуска (core/access.ts): Турбо — янтарным, как всё, что идёт без карточек. */
export const ACCESS_MENU: MenuOption<Access>[] = ACCESS_KEYS.map((k) => {
  const Icon = ACCESS_ICON[k];
  return { value: k, label: ACCESS[k].label, hint: ACCESS[k].tip, icon: <Icon size={13} />, ...(k === "turbo" ? { tone: "amber" as const } : {}) };
});

/**
 * Модели, которые годятся ведущему и разведке: у них нет причины недоступности от ядра (leadWhy), остальные — только
 * исполнители. Текущее значение, которого нет в списке, остаётся первым пунктом и словами: меню не показывает чужое.
 */
export function leadModelOptions(models: readonly ModelOption[], current: string): MenuOption[] {
  const own = models.filter((m) => !m.leadWhy);
  const list = own.some((m) => m.value === current) ? own : [models.find((m) => m.value === current) ?? goneOption(models, current), ...own];
  return list.map((m) => ({ value: m.value, label: m.label, hint: m.hint, badge: modelBadge(m) }));
}

/** Пункты меню уровня мышления с подписью, чей это уровень: «мышление: high», «разведка: по умолчанию». */
export function effortOptions(who: string, model: string, models: readonly ModelOption[], current: string, applied?: string): MenuOption[] {
  return effortMenu(model, models, current, applied).map((o) => ({ ...o, label: `${who}: ${o.label}` }));
}

/** Помощник: его модель и уровень мышления живут в профиле ведущего, а не в общих настройках. */
type HelperLead = Pick<LeadView, "id" | "name" | "senior"> | null | undefined;
const isHelper = (l: HelperLead): l is Pick<LeadView, "id" | "name" | "senior"> => !!l && !l.senior;

/** Записать роль Джарвиса. false — отказ уже показан. Ядро, запущенное до ролей, поле молча пропускает: говорим как есть. */
async function saveLeadRole(patch: Partial<RolePick>, onSaved?: Saved): Promise<boolean> {
  const res = await updateSettings({ roles: { lead: patch } });
  if (!res) return false;
  onSaved?.(res);
  if (!res.roles) announce({ tone: "amber", title: "Настройка не применена", detail: "Ядро запущено до этой сборки: перезапусти его" });
  return !!res.roles;
}

/**
 * Сменить модель Джарвиса или помощника и сказать об этом. label — подпись выбранной модели для уведомления, moves — её ведёт
 * другая программа, чем нынешний разговор.
 */
async function changeLeadModel(model: string, label: string, moves: boolean, onSaved?: Saved, lead?: HelperLead): Promise<void> {
  const detail = moves ? "Со следующего хода разговор начнётся заново, с выжимкой прежнего" : "Применится сразу, разговор сохранён";
  if (isHelper(lead)) {
    if (!(await updateLead(lead.id, { model }))) return;
    return void announce({ tone: "lime", title: `Модель помощника ${lead.name}: ${label}`, detail });
  }
  if (await saveLeadRole({ model }, onSaved)) announce({ tone: "lime", title: `Модель Джарвиса: ${label}`, detail });
}

/** Сменить уровень мышления Джарвиса или помощника и сказать об этом; пустая строка — «по умолчанию». */
export async function changeLeadEffort(effort: string, onSaved?: Saved, lead?: HelperLead): Promise<void> {
  if (isHelper(lead)) {
    if (!(await updateLead(lead.id, { effort }))) return;
    return void announce({ tone: "lime", title: `Мышление помощника ${lead.name}: ${effort || "по умолчанию"}`, detail: effort ? EFFORT_COST : "Действует уровень самой модели" });
  }
  if (await saveLeadRole({ effort }, onSaved)) announce({ tone: "lime", title: `Мышление Джарвиса: ${effort || "по умолчанию"}`, detail: effort ? EFFORT_COST : "Действует уровень самой модели" });
}

/**
 * Сохранить резервы Джарвиса (общие настройки) или помощника (его профиль) и сказать об этом. Отказ ядра (модель не годится
 * ведущему, больше четырёх) — тостом со словами ядра и false: меню возвращается к сохранённому списку.
 */
export async function changeLeadFallbacks(next: string[], label: string, onSaved?: Saved, lead?: HelperLead): Promise<boolean> {
  const detail = next.length ? "Квота выбранной модели кончится — ход пойдёт сюда, с причиной в ленте" : "Кончится квота — вкладка подождёт сброса";
  if (isHelper(lead)) {
    if (!(await updateLead(lead.id, { fallbacks: next }))) return false;
    announce({ tone: "lime", title: `Помощник ${lead.name}: ${label.toLowerCase()}`, detail });
    return true;
  }
  if (!(await saveLeadRole({ fallbacks: next }, onSaved))) return false;
  announce({ tone: "lime", title: `Джарвис: ${label.toLowerCase()}`, detail });
  return true;
}

/** Кнопка внизу меню модели: перечитать список моделей у включённых программ. */
export function RefreshModelsButton() {
  const [reloading, setReloading] = useState(false);
  const refresh = async () => {
    setReloading(true);
    const list = await refreshModels(true);
    setReloading(false);
    if (list?.length) announce({ tone: "lime", title: "Список моделей обновлён", detail: `Моделей в списке: ${list.filter((m) => !m.ref).length}` });
    else announce({ tone: "amber", title: "Не удалось обновить модели", detail: "Показан последний доступный список" });
  };
  return (
    <button type="button" className="smenu-action" onClick={() => void refresh()} disabled={reloading}>
      <RefreshCw size={12} className={reloading ? "spin" : ""} />
      <span>{reloading ? "Спрашиваю программы…" : "Обновить список моделей"}</span>
    </button>
  );
}

const NO_SETTINGS = {} as Settings;

/** Меню модели ведущего: список из ядра, смена модели с уведомлением и кнопка «обновить список». */
export function useModelMenu(current: string, onSaved?: Saved, lead?: HelperLead) {
  const models = useModels();
  // «Авто» — выбор роли Джарвиса; у помощника модель всегда названа, а ядро до ролей пустую не примет
  const auto = useStore((s) => !!s.snap?.roles) && !isHelper(lead);
  const settings = useStore((s) => s.snap?.settings) ?? NO_SETTINGS;
  const names = useNames(settings);
  const talk = useLeadRun(isHelper(lead) ? lead.id : SENIOR)?.model;
  const options = useMemo(() => {
    const list = leadModelOptions(models, current).filter((m) => m.value);
    return leadTalkMenu(auto ? [{ value: "", label: "Авто", hint: "рабочая модель основной подписки" }, ...list] : list, talk, settings, models, names);
  }, [models, current, auto, talk, settings, names]);
  const change = (model: string) => changeLeadModel(model, options.find((m) => m.value === model)?.label ?? model, movesTalk(model, talk, settings, models), onSaved, lead);
  return { options, change, footer: <RefreshModelsButton /> };
}

/**
 * Меню уровня мышления ведущего: уровни — у выбранной модели, смена применяется сразу, программа и разговор прежние.
 * applied — уровень, на котором разговор ведущего работает при «по умолчанию» (appliedEffort его запуска).
 */
export function useEffortMenu(model: string, current: string, onSaved?: Saved, lead?: HelperLead, applied?: string) {
  const models = useModels();
  // Модель «Авто» — пустая строка: уровни берутся у той, на которой роль работает сейчас
  const now = useStore((s) => s.snap?.roles?.find((r) => r.id === "lead")?.now?.model);
  const real = model || (!isHelper(lead) && now) || "default";
  const options = useMemo(() => effortOptions("мышление", real, models, current, applied), [real, models, current, applied]);
  const change = (effort: string) => changeLeadEffort(effort, onSaved, lead);
  return { options, change };
}
