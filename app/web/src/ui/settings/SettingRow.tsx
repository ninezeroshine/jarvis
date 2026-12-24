// Отрисовка записи реестра: на странице — название с пояснением, контрол справа и ответ на сохранение у строки; в
// короткой панели Джарвиса (inline) — всё в одну строку, пояснение подсказкой.
import { ArrowRight, X } from "lucide-react";
import { DEFAULTS, isChanged } from "../../lib/settings.ts";
import { SelectMenu } from "../primitives.tsx";
import { useNames } from "./names.ts";
import type { Control, SettingDef, SettingsCtx } from "./registry.tsx";
import { RowStatus, useRowSave } from "./save.tsx";

const text = (t: string | ((c: SettingsCtx) => string), c: SettingsCtx) => (typeof t === "function" ? t(c) : t);

/** Настройка одной программы (onlyOn): idle — программа выключена, и настройка ничего не меняет; note — об этом словами. */
function useOnly(def: SettingDef, c: SettingsCtx): { idle: boolean; note: string | null } {
  const names = useNames(c.s);
  const list = c.s.engineList ?? [];
  const only = list.find((e) => e.id === def.onlyOn);
  if (!only) return { idle: false, note: null };
  if (!only.on) return { idle: true, note: `Работает только на ${names[only.id]}, а эта подписка выключена` };
  return { idle: false, note: list.some((e) => e.on && e !== only) ? `Работает только на ${names[only.id]}` : null };
}

/** busy — прошлая правка строки ещё сохраняется. */
function ControlView({ ctl, c, busy }: { ctl: Control; c: SettingsCtx; busy?: boolean }) {
  if (ctl.show && !ctl.show(c)) return null;
  switch (ctl.kind) {
    case "select":
      return <SelectMenu value={ctl.value(c)} onChange={(v) => ctl.set(v, c)} options={ctl.options(c)} ariaLabel={ctl.aria} width={ctl.width} />;
    case "switch": {
      const on = ctl.on(c);
      return (
        <button type="button" className={`switch-btn ${on ? "is-on" : ""}`} onClick={() => ctl.set(!on, c)} aria-pressed={on} aria-label={ctl.aria}>
          <span className="switch-track">
            <i />
          </span>
          <span>{on ? "вкл" : "выкл"}</span>
        </button>
      );
    }
    case "chips": {
      const items = ctl.items(c);
      if (!items.length) return <span className="faint">{ctl.empty}</span>;
      return items.map((d) => (
        <button key={d} type="button" className="chip chip-ghost site-chip" aria-disabled={busy || undefined} onClick={() => !busy && ctl.remove(d, c)} aria-label={ctl.aria(d)}>
          {d} <X size={11} />
        </button>
      ));
    }
    case "note": {
      const t = ctl.text(c);
      return t && <span className="faint">{t}</span>;
    }
    case "link":
      return (
        <a className="btn btn-sm" href={ctl.href}>
          {ctl.text} <ArrowRight size={12} />
        </a>
      );
  }
}

function PageRow({ def, c }: { def: SettingDef; c: SettingsCtx }) {
  const { said, save, busy } = useRowSave(c.onSaved);
  const { idle, note } = useOnly(def, c);
  const own: SettingsCtx = { ...c, save: (patch) => void save(patch) };
  const label = text(def.label, c);
  const changed = !!def.keys && isChanged(c.s, def.keys);
  const back = () => own.save(Object.fromEntries(def.keys!.map((k) => [k, DEFAULTS[k]])) as Partial<Parameters<typeof save>[0]>);
  return (
    <div className={`set-row ${def.body ? "set-row-wide" : ""} ${idle ? "is-idle" : ""}`} data-setting={def.id} role="group" aria-label={label}>
      <div className="set-text">
        <div className="set-name">
          {label}
          {changed && (
            <>
              <span className="set-dot" role="img" aria-label={`Изменено, по умолчанию ${def.base}`} data-tip={`Изменено, по умолчанию ${def.base}`} />
              <button type="button" className="set-back" onClick={back} aria-label={`Вернуть «${label}»: ${def.base}`}>
                Вернуть
              </button>
            </>
          )}
        </div>
        {def.about && <p className="set-about">{def.about}</p>}
        {note && <p className={idle ? "set-only" : "set-about"}>{note}</p>}
      </div>
      <div className="set-controls">{def.body ? def.body(own) : def.controls?.map((ctl, i) => <ControlView key={i} ctl={ctl} c={own} busy={busy} />)}</div>
      <RowStatus said={said} />
    </div>
  );
}

export function SettingRow({ def, c, layout }: { def: SettingDef; c: SettingsCtx; layout: "inline" | "page" }) {
  if (def.available && !def.available(c)) return null;
  if (def.render) return <>{def.render(c)}</>;
  return layout === "page" ? <PageRow def={def} c={c} /> : <InlineRow def={def} c={c} />;
}

function InlineRow({ def, c }: { def: SettingDef; c: SettingsCtx }) {
  const { idle, note } = useOnly(def, c);
  return (
    <div className={`jbar-sub jbar-sites ${idle ? "is-idle" : ""}`} data-setting={def.id}>
      <span className="faint" {...(def.about ? { "data-tip-below": true, "data-tip": def.about } : {})}>
        {text(def.label, c)}:
      </span>
      {def.controls?.map((ctl, i) => <ControlView key={i} ctl={ctl} c={c} />)}
      {idle && <span className="set-only">{note}</span>}
    </div>
  );
}
