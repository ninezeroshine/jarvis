// Сколько места занимают вложения и кнопка очистки. Удаление необратимо, поэтому идёт в два шага и называет число
// файлов; оригиналы остаются у владельца, удаляются только копии Jarvis.
import { useEffect, useState } from "react";
import { clearAll, sizeText, usage, type AttachmentsUsage } from "../lib/attachments.ts";
import { plural } from "../lib/format.ts";
import { announce } from "../lib/store.ts";

export function AttachmentsRow() {
  const [u, setU] = useState<AttachmentsUsage | null>(null);
  const [failed, setFailed] = useState(false);
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void usage().then((r) => (r ? setU(r) : setFailed(true)));
  }, []);
  const clear = async () => {
    setBusy(true);
    const r = await clearAll();
    setBusy(false);
    setAsking(false);
    if (!r) return announce({ tone: "coral", title: "Вложения не очищены", detail: "Ядро не ответило. Попробуй ещё раз." });
    setU((cur) => (cur ? { ...cur, files: r.files, bytes: r.bytes } : cur));
    announce({ tone: "lime", title: `Удалено вложений: ${r.removed}`, detail: "В истории они остались подписями «удалён по сроку»" });
  };
  return (
    <div className="set-controls">
      {failed ? (
        <span className="amber">Ядро не ответило, сколько места занято</span>
      ) : !u ? (
        <span className="faint">Считаю…</span>
      ) : (
        <>
          <span className="faint" data-tip-below data-tip={`Отправленное хранится ${u.days} дней, неотправленное — сутки; сверх ${sizeText(u.quota)} удаляются самые старые. Оригиналы файлов остаются у тебя.`}>
            {u.files} {plural(u.files, ["файл", "файла", "файлов"])}, {u.files ? sizeText(u.bytes) : "пусто"} · хранить {u.days} дней
          </span>
          {asking ? (
            <>
              <span className="amber">
                Удалить отправленные вложения — до {u.files} {plural(u.files, ["файла", "файлов", "файлов"])}? Вернуть будет нельзя.
              </span>
              <button type="button" className="btn btn-sm" disabled={busy} onClick={() => void clear()}>
                {busy ? "Удаляю…" : "Удалить"}
              </button>
              <button type="button" className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setAsking(false)}>
                Отмена
              </button>
            </>
          ) : (
            u.files > 0 && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setAsking(true)}>
                Очистить сейчас
              </button>
            )
          )}
        </>
      )}
    </div>
  );
}
