// Уведомления этого браузера: выключатель и три галочки. Настройка у каждого устройства своя (lib/notify.ts).
import { useState } from "react";
import { NEWS_KINDS, type NewsKind } from "../../../core/news.ts";
import { AWAY } from "../lib/away.ts";
import { rereadNotify, setNotify, useNotify, type NotifyState } from "../lib/notify.ts";
import { announce } from "../lib/store.ts";

const LABEL: Record<NewsKind, string> = { wait: "Ждёт решения", done: "Закончено", broken: "Сломалось" };
/** Почему здесь не включить. */
const WHY: Partial<Record<NotifyState, string>> = {
  unsupported: "Этот браузер уведомлений не показывает",
  install: "На iPhone и iPad уведомления приходят панели, которая стоит на экране «Домой»: в Safari нажми «Поделиться», потом «На экран „Домой“», открой Jarvis оттуда и включи их здесь",
  password: "Ты вошёл паролем. Уведомления приходят устройству, которое подключено по коду",
};

export function NotifyRow() {
  const { state, kinds } = useNotify();
  const [busy, setBusy] = useState(false);
  const on = state === "on";
  const save = async (next: readonly NewsKind[] | null) => {
    setBusy(true);
    try {
      await setNotify(next);
      if (next && !on) announce({ tone: "lime", title: "Включены", detail: AWAY ? "Придут и с закрытой панелью" : "Придут, когда панель не на переднем плане" });
    } catch (e) {
      announce({ tone: "amber", title: next && !on ? "Уведомления не включены" : "Настройка не сохранилась", detail: (e as Error).message });
    } finally {
      setBusy(false);
    }
  };
  if (WHY[state]) return <p className="notify-why">{WHY[state]}</p>;
  if (state === "error")
    return (
      <p className="notify-why">
        Домашний компьютер не ответил. <button type="button" className="btn btn-sm" onClick={() => void rereadNotify()}>Повторить</button>
      </p>
    );
  return (
    <>
      <div className="notify-row">
        <button type="button" className={`switch-btn ${on ? "is-on" : ""}`} onClick={() => !busy && state !== "loading" && void save(on ? null : NEWS_KINDS)} aria-pressed={on} aria-busy={busy || state === "loading"} aria-label="Уведомления на этом устройстве">
          <span className="switch-track"><i /></span>
          <span>{busy && !on ? "включаю…" : on ? "вкл" : "выкл"}</span>
        </button>
        {on &&
          NEWS_KINDS.map((k) => (
            <label key={k} className="set-check">
              <input type="checkbox" checked={kinds.includes(k)} disabled={busy} onChange={(e) => void save(NEWS_KINDS.filter((x) => (x === k ? e.target.checked : kinds.includes(x))))} />
              <span>{LABEL[k]}</span>
            </label>
          ))}
      </div>
      {state === "blocked" && <p className="notify-why amber">Браузер запретил уведомления этой странице: разреши их в настройках сайта (значок слева от адреса) и включи снова.</p>}
    </>
  );
}
