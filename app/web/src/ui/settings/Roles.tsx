// «Кто на чём работает»: одна строка — одна роль. Строки, причины и «сейчас» считает ядро (snap.roles), панель только
// меняет выбор. С одной подпиской имён программ и «Разделить обязанности» нет: выбирать не из чего.
import { Brain, ChevronDown, Split, Undo2 } from "lucide-react";
import { useState } from "react";
import type { ModelOption, RoleId, RolePick, RoleView, Settings } from "../../lib/types.ts";
import { SENIOR, useLead, useLeadRun } from "../../lib/leads.ts";
import { href } from "../../lib/router.ts";
import { allAuto, hasFallbacks, isLeadRole, leadTalkMenu, roleEffortMenu, roleModelMenu, roleNow, roleTarget, splitPreview, type RoleChange } from "../../lib/settings.ts";
import { useStore } from "../../lib/store.ts";
import { FallbackMenu, RouteLine, fallbacksLabel } from "../Fallbacks.tsx";
import { SWITCH_ROLE } from "../../../../core/roles.ts";
import { ULTRA, UltraSwitch } from "../UltraCode.tsx";
import { SelectMenu } from "../primitives.tsx";
import { RefreshModelsButton } from "./jarvis.tsx";
import { useNames } from "./names.ts";
import { RowStatus, useRowSave, type RowSave } from "./save.tsx";

interface Ctx {
  s: Settings;
  models: readonly ModelOption[];
  onSaved?: (s: Settings) => void;
}
const several = (s: Settings) => (s.engineList ?? []).filter((e) => e.on).length > 1;

/** Меню модели и мышления роли — одни и те же в таблице и в шапке Джарвиса. */
function RoleMenus({ r, c, save }: { r: RoleView; c: Ctx; save: RowSave }) {
  const names = useNames(c.s);
  const set = (patch: Partial<RolePick>) => void save({ roles: { [r.id]: patch } });
  const talk = useLeadRun(SENIOR)?.model;
  const items = roleModelMenu(r, c.s, c.models, names);
  const model = r.id === "lead" ? leadTalkMenu(items, talk, c.s, c.models, names) : items;
  const effort = roleEffortMenu(r, c.s, c.models);
  return (
    <>
      <SelectMenu value={r.pick.model} onChange={(m) => set({ model: m })} options={model} ariaLabel={`Модель: ${r.title}`} width={300} footer={<RefreshModelsButton />} />
      <SelectMenu {...effort} onChange={(e) => set({ effort: e })} icon={<Brain size={12} />} ariaLabel={`Мышление: ${r.title}`} tip={r.advice ? `Совет: ${r.advice}` : undefined} width={260} />
    </>
  );
}

function LeadRoute() {
  return <RouteLine route={useLead(SENIOR)?.route} />;
}

export function RoleRow({ r, c, change }: { r: RoleView; c: Ctx; change?: RoleChange }) {
  const names = useNames(c.s);
  const { said, save } = useRowSave(c.onSaved);
  const [open, setOpen] = useState(false);
  const many = several(c.s);
  const spare = r.pick.fallbacks;
  return (
    <div className="role-row" data-setting={`role-${r.id}`} role="group" aria-label={r.title}>
      <div className="set-text">
        <div className="set-name">{r.title}</div>
        <p className="set-about">{r.about}</p>
      </div>
      {change ? (
        <div className={`role-change ${change.same ? "is-same" : ""}`}>
          {change.same ? (
            <span className="faint">остаётся {change.was}</span>
          ) : (
            <>
              <span className="faint">{change.was}</span>
              <span aria-hidden>→</span>
              <span className="sr-only">станет</span>
              <b>{change.will}</b>
            </>
          )}
          {change.spare && <span className="faint">запасные: {change.spare}</span>}
        </div>
      ) : (
        <>
          <div className="role-menus">
            <RoleMenus r={r} c={c} save={save} />
            {hasFallbacks(r.id) && (
              <button type="button" className={`btn btn-ghost btn-sm role-more ${open ? "is-open" : ""}`} aria-expanded={open} onClick={() => setOpen((v) => !v)}>
                {spare.length ? `Запасных: ${spare.length}` : "Запасные"} <ChevronDown size={12} />
              </button>
            )}
          </div>
          <p className="role-now faint">{roleNow(r, names, many)}</p>
          {r.id === SWITCH_ROLE && (
            <div className="role-spare">
              <UltraSwitch
                model={roleTarget(r.id, c.s, c.models) ?? ""}
                place={SWITCH_ROLE}
                on={!!r.pick.on?.includes(ULTRA)}
                onChange={(on) => void save({ roles: { [r.id]: { on: on ? [ULTRA] : [] } } })}
                aria={`Ultra Code: ${r.title}`}
              />
            </div>
          )}
          {open && (
            <div className="role-spare">
              <FallbackMenu
                models={c.models}
                chosen={r.pick.model || roleTarget(r.id, c.s, c.models) || ""}
                value={spare}
                forLead={isLeadRole(r.id)}
                ariaLabel={`Запасные модели: ${r.title}`}
                onSave={(fallbacks) => save({ roles: { [r.id]: { fallbacks } } }).then((s) => !!s)}
              />
              <span className="faint">{spare.length ? fallbacksLabel(c.models, spare) : "Кончится лимит — роль подождёт его обновления"}</span>
              {r.id === "lead" && <LeadRoute />}
            </div>
          )}
          {r.problem && (
            <div className="role-problem">
              <span className="amber">{r.problem}</span>
              {r.pick.model && (
                <button type="button" className="btn btn-sm" onClick={() => void save({ roles: { [r.id]: { model: "" } } })}>
                  Поставить «Авто»
                </button>
              )}
              <a className="btn btn-ghost btn-sm" href={href.settings("subscriptions")}>
                Открыть подписки
              </a>
            </div>
          )}
          <RowStatus said={said} />
        </>
      )}
    </div>
  );
}

/** Таблица целиком: две кнопки сверху и строки. «Разделить» сначала показывает «было → станет» в этих же строках. */
export function RolesTable({ c }: { c: Ctx }) {
  const roles = useStore((s) => s.snap?.roles);
  const names = useNames(c.s);
  const { said, save } = useRowSave(c.onSaved);
  const [preview, setPreview] = useState<RoleChange[] | null>(null);
  /** Выбор до последней общей правки: одно нажатие меняет все роли, поэтому и возвращается одним. */
  const [before, setBefore] = useState<Partial<Record<RoleId, RolePick>> | null>(null);
  if (!roles) return <p className="set-calm">Перезапусти ядро, чтобы увидеть, кто на чём работает.</p>;

  const picks = Object.fromEntries(roles.map((r) => [r.id, r.pick])) as Record<RoleId, RolePick>;
  const preset = async (rolesPreset: "auto" | "split") => {
    const s = await save({ rolesPreset });
    if (!s) return;
    setBefore(picks);
    setPreview(null);
  };
  const undo = async () => {
    if (before && (await save({ roles: before }))) setBefore(null);
  };
  const many = several(c.s);
  const split = many ? splitPreview(roles, c.s, c.models, names) : null;
  const done = !!split && split.every((x) => x.noop);
  return (
    <>
      <div className="roles-head">
        {preview ? (
          <>
            <span>Так станет, если разделить обязанности. Пока ничего не изменилось.</span>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => void preset("split")} autoFocus>
              Применить
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setPreview(null)}>
              Отмена
            </button>
          </>
        ) : (
          <>
            <button type="button" className="btn btn-sm" onClick={() => void preset("auto")} disabled={allAuto(roles)} data-tip={allAuto(roles) ? "Всё уже стоит на «Авто»" : "Модель, мышление и запасные каждой роли вернутся на «Авто», Ultra Code выключится"}>
              {many ? "Всё на основной" : "Всё на «Авто»"}
            </button>
            {split && (
              <button type="button" className="btn btn-sm" onClick={() => setPreview(split)} disabled={done} data-tip={done ? "Обязанности уже разделены" : "Сначала покажу, что изменится"}>
                <Split size={12} /> Разделить обязанности
              </button>
            )}
            {before && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => void undo()}>
                <Undo2 size={12} /> Вернуть, как было
              </button>
            )}
          </>
        )}
        <RowStatus said={said} />
      </div>
      {roles.map((r) => (
        <RoleRow key={r.id} r={r} c={c} change={preview?.find((x) => x.id === r.id)} />
      ))}
    </>
  );
}

/** Короткий вид в шапке Джарвиса: только его строка и ссылка на остальные. В узкой панели меню стоят строкой выше. */
export function LeadRoleBrief({ c, compact }: { c: Ctx; compact?: boolean }) {
  const lead = useStore((s) => s.snap?.roles)?.find((r) => r.id === "lead");
  const { said, save } = useRowSave(c.onSaved);
  return (
    <div className="jbar-sub jbar-sites" data-setting="leadRole">
      <Brain size={13} />
      {lead && !compact && (
        <>
          <span className="faint" data-tip-below data-tip={lead.about}>
            {lead.title}:
          </span>
          <RoleMenus r={lead} c={c} save={save} />
        </>
      )}
      <a className="btn btn-ghost btn-sm" href={href.settings("roles")}>
        {compact ? "Кто на чём работает →" : "Все роли →"}
      </a>
      <RowStatus said={said} />
    </div>
  );
}
