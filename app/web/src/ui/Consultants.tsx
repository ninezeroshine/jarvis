// «Второе мнение»: внешние модели, которых Джарвис может спросить сам. Список приходит из реестра ядра вместе
// со способностями каждого консультанта (уровни мышления, продолжение разговора, чтение проекта, остаток лимита,
// черновики правок), поэтому новый консультант появляется здесь без правок панели. По умолчанию всё выключено: вопрос и контекст
// уходят стороннему сервису, и включает это только владелец.
import { Brain, Gauge, MessagesSquare, RefreshCw } from "lucide-react";
import { useState } from "react";
import { refreshConsultantLimits, type SettingsPatch } from "../lib/control.ts";
import { ago, plural } from "../lib/format.ts";
import type { ConsultantInfo, Settings } from "../lib/types.ts";
import { SelectMenu } from "./primitives.tsx";

type Saved = (s: Settings) => void;
type Save = (patch: Partial<SettingsPatch>) => void;

/** Потолок вызовов в день — предохранитель по желанию владельца; по умолчанию его нет. */
const CAPS = [10, 20, 50, 100];

function resetText(at: number | null): string {
  if (!at) return "";
  const d = new Date(at);
  const sameDay = d.toDateString() === new Date().toDateString();
  const time = d.toLocaleTimeString("ru-RU", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? `обновится в ${time}` : `обновится ${d.toLocaleDateString("ru-RU", { day: "numeric", month: "long" })} в ${time}`;
}

/** Остаток лимита подписки, как его отдал сам сервис. Читается после каждого вопроса и по кнопке. */
function Limits({ c, onSaved }: { c: ConsultantInfo; onSaved?: Saved }) {
  const [busy, setBusy] = useState(false);
  if (!c.seesLimits) return <span className="faint">остаток лимита {c.sendsTo} этот консультант не показывает</span>;
  const refresh = async () => {
    setBusy(true);
    const r = await refreshConsultantLimits(c.id);
    setBusy(false);
    if (r) onSaved?.(r);
  };
  return (
    <>
      {c.limits?.length ? (
        c.limits.map((l) => (
          <span key={l.window} className={l.remainingPct <= 10 ? "coral" : l.remainingPct <= 30 ? "amber" : "faint"} data-tip-below data-tip={resetText(l.resetsAt) || undefined}>
            {l.window}: осталось {l.remainingPct}%
          </span>
        ))
      ) : (
        <span className="faint">остаток лимита {c.sendsTo} ещё не читали</span>
      )}
      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={busy}
        onClick={() => void refresh()}
        aria-label={`Обновить остаток лимита ${c.title}`}
        data-tip-below
        data-tip={c.limitsAt ? `Лимит ${c.sendsTo}, замер ${ago(c.limitsAt)}. Модель при обновлении не вызывается.` : `Спросить остаток лимита у ${c.sendsTo}. Модель при этом не вызывается.`}
      >
        <RefreshCw size={12} className={busy ? "spin" : ""} /> {busy ? "читаю…" : "обновить"}
      </button>
    </>
  );
}

function ConsultantRow({ c, save: put, onSaved }: { c: ConsultantInfo; save: Save; onSaved?: Saved }) {
  const save = (patch: SettingsPatch["consultants"][string]) => put({ consultants: { [c.id]: patch } });
  const can = [c.continues && "продолжает разговор", c.readsProject && "читает папку проекта (без секретов)"].filter(Boolean).join(", ");
  const caps = c.dailyCap && !CAPS.includes(c.dailyCap) ? [...CAPS, c.dailyCap].sort((a, b) => a - b) : CAPS;
  return (
    <>
      <div className="jbar-sub jbar-sites">
        <MessagesSquare size={13} />
        <button
          type="button"
          className={`switch-btn ${c.enabled ? "is-on" : ""}`}
          onClick={() => save({ on: !c.enabled })}
          aria-pressed={c.enabled}
          aria-label={`Второе мнение: ${c.title}`}
          data-tip-below
          data-tip={`Джарвис сам спрашивает ${c.title} на развилке, приёмке и трудном баге. Вопрос и контекст уходят в ${c.sendsTo}; значения ключей из хранилища вырезаются до отправки. ${can ? `Умеет: ${can}. ` : ""}Каждый вопрос виден в ленте разговора. В утреннем обходе не вызывается.`}
        >
          <span className="switch-track"><i /></span>
          <span>{c.title}</span>
        </button>
        {!c.enabled && <span className="faint">выкл · вопросы уходят в {c.sendsTo}</span>}
        {c.enabled && c.efforts.length > 0 && (
          <SelectMenu
            value={c.effort}
            onChange={(effort) => save({ effort })}
            options={c.efforts.map((e) => ({ value: e.id, label: `мышление: ${e.title}` }))}
            icon={<Brain size={12} />}
            ariaLabel={`Уровень мышления ${c.title} по умолчанию`}
            width={210}
          />
        )}
        {c.enabled && (
          <SelectMenu
            value={c.dailyCap ? String(c.dailyCap) : ""}
            onChange={(v) => save({ dailyCap: v ? Number(v) : null })}
            options={[{ value: "", label: "без потолка", hint: "счётчик только считает" }, ...caps.map((n) => ({ value: String(n), label: `до ${n} в день`, hint: "сверх этого Джарвис получит отказ до завтра" }))]}
            icon={<Gauge size={12} />}
            ariaLabel={`Потолок вызовов ${c.title} в день`}
            width={250}
          />
        )}
      </div>
      {c.enabled && c.drafts && (
        <div className="jbar-sub jbar-sites jbar-more">
          <button
            type="button"
            className={`switch-btn ${c.draftsOn ? "is-on" : ""}`}
            onClick={() => save({ drafts: !c.draftsOn })}
            aria-pressed={!!c.draftsOn}
            aria-label={`Черновики правок: ${c.title}`}
            data-tip-below
            data-tip={`Джарвис может попросить ${c.title} подготовить правки в проекте. ${c.title} читает копию проекта без .env и ключей и возвращает патч; код проекта при этом уходит в ${c.sendsTo}. Сам он файлы не меняет: в проект патч попадает только по твоему клику «Применить» на карточке, где виден весь дифф.`}
          >
            <span className="switch-track"><i /></span>
            <span>Черновики правок</span>
          </button>
          <span className="faint">{c.draftsOn ? "в проект — только по твоему клику на карточке" : `выкл · код проекта уходил бы в ${c.sendsTo}`}</span>
        </div>
      )}
      {c.enabled && (
        <div className="jbar-sub jbar-sites jbar-more">
          <span className="faint">
            сегодня {c.usedToday}
            {c.dailyCap ? ` из ${c.dailyCap}` : ""} {plural(c.usedToday, ["вызов", "вызова", "вызовов"])}
            {c.conversations > 0 && ` · ${c.conversations} ${plural(c.conversations, ["разговор", "разговора", "разговоров"])} в памяти (хранятся сутки)`}
          </span>
          <Limits c={c} onSaved={onSaved} />
        </div>
      )}
    </>
  );
}

export function ConsultantsRow({ settings, save, onSaved }: { settings: Settings; save: Save; onSaved?: Saved }) {
  // Ядро, запущенное до этой сборки, присылает консультанта без уровней, потолка и лимита: до перезапуска показываем то, что есть
  const list = (settings.consultantList ?? []).map((c) => ({ ...c, efforts: c.efforts ?? [], effort: c.effort ?? "", dailyCap: c.dailyCap ?? null, conversations: c.conversations ?? 0, limits: c.limits ?? null, limitsAt: c.limitsAt ?? null }));
  if (!list.length) return null;
  return (
    <>
      {list.map((c) => (
        <ConsultantRow key={c.id} c={c} save={save} onSaved={onSaved} />
      ))}
    </>
  );
}
