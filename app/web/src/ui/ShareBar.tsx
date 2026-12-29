// Полоса «Поделиться»: сколько файла скачалось, «Готово, поделиться», когда касание успело устареть, или почему не вышло.
// Скачивание и системное окно — lib/share.ts.
import { Loader2, Share2, X } from "lucide-react";
import { dropShare, openShare, useSharing } from "../lib/share.ts";

export function ShareBar() {
  const s = useSharing();
  if (!s) return null;
  return (
    <div className={`share-bar is-${s.state}`} role="status">
      {s.state === "load" && <Loader2 size={15} className="spin" aria-hidden />}
      <span className="share-text">
        <b className="clip">{s.name}</b>
        <span>{s.state === "load" ? `Скачиваю, чтобы передать: ${s.pct} %` : s.state === "ready" ? "Файл скачан" : s.error}</span>
      </span>
      {s.state === "ready" && (
        <button type="button" className="btn btn-sm btn-primary" onClick={() => void openShare()} autoFocus>
          <Share2 /> Готово, поделиться
        </button>
      )}
      <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={dropShare} aria-label={s.state === "load" ? "Отменить" : "Убрать"}>
        <X />
      </button>
    </div>
  );
}
