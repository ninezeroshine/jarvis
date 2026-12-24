// Уведомления вне вкладки: выключатель в настройках. Разрешение браузера спрашивается по клику на нём.
// Настройка хранится в этом браузере, а не в ядре: в другом браузере её включают отдельно.
import { setNotify, useNotifyState } from "../lib/notify.ts";
import { announce } from "../lib/store.ts";

export function NotifyRow() {
  const st = useNotifyState();
  if (st === "unsupported") return <span className="faint">Этот браузер уведомлений не показывает</span>;
  const toggle = async () => {
    const next = await setNotify(st !== "on");
    if (next === "on") announce({ tone: "lime", title: "Уведомления включены", detail: "Придут, когда панель не на переднем плане" });
    else if (st !== "on") announce({ tone: "amber", title: "Уведомления не включены", detail: next === "blocked" ? "Браузер запретил их этой странице" : "Браузер не дал разрешения" });
  };
  return (
    <>
      <button type="button" className={`switch-btn ${st === "on" ? "is-on" : ""}`} onClick={() => void toggle()} aria-pressed={st === "on"} aria-label="Уведомления Windows">
        <span className="switch-track"><i /></span>
        <span>{st === "on" ? "вкл" : "выкл"}</span>
      </button>
      {st === "blocked" && <span className="amber">Браузер запретил уведомления этой странице: разреши их в настройках сайта (значок слева от адреса) и включи снова.</span>}
    </>
  );
}
