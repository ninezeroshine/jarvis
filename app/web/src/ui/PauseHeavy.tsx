// «Приостановить самых тяжёлых» при тревоге памяти: в строке уведомления острова и в карточке «Машина» монитора.
import { Pause } from "lucide-react";
import { useState } from "react";
import { pauseHeavy } from "../lib/control.ts";

/**
 * Мягкая пауза по всем ведущим и тормоз их команд (core/resources.ts). Итог ядро присылает уведомлением; пока запрос
 * идёт, кнопка занята — второй клик не ставит паузу дважды.
 */
export function PauseHeavyButton({ className }: { className: string }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className={className}
      disabled={busy}
      onClick={() => {
        setBusy(true);
        void pauseHeavy().finally(() => setBusy(false));
      }}
    >
      <Pause size={12} /> {busy ? "Ставлю паузу…" : "Приостановить самых тяжёлых"}
    </button>
  );
}
