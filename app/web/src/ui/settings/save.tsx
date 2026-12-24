// Ответ на сохранение — у самой строки: «Сохранено» или отказ словами ядра. Контролы нарисованы по снимку ядра, поэтому
// после отказа значение возвращается само, а причина остаётся на виду до следующей правки.
import { useCallback, useEffect, useRef, useState } from "react";
import type { Settings } from "../../lib/types.ts";
import { saveSettings, type SettingsPatch } from "../../lib/control.ts";

export interface Said {
  tone: "ok" | "wait" | "bad";
  text: string;
}
/** Сеть молчит — браузер отвечает по-английски («Failed to fetch»), отказ ядра приходит его словами. */
export const reason = (e: unknown) => (e instanceof TypeError ? "ядро не ответило, попробуй ещё раз" : (e as Error).message);

/**
 * Действие строки: пока идёт дольше 300 мс — «wait», потом «ok» на пару секунд или причина отказа. busy — идёт прямо сейчас,
 * с первого мгновения: по нему ждёт всё, что второй раз подряд нажимать нельзя.
 */
export function useRowAct() {
  const [said, setSaid] = useState<Said | null>(null);
  const [busy, setBusy] = useState(false);
  const timer = useRef(0);
  const turn = useRef(0);
  useEffect(() => () => clearTimeout(timer.current), []);
  const act = useCallback(async <T,>(fn: () => Promise<T>, words: { wait: string; ok: string; fail: string }): Promise<T | null> => {
    const my = ++turn.current;
    const say = (s: Said | null) => my === turn.current && setSaid(s);
    clearTimeout(timer.current);
    setSaid(null);
    setBusy(true);
    timer.current = window.setTimeout(() => say({ tone: "wait", text: words.wait }), 300);
    try {
      const r = await fn();
      if (my === turn.current) clearTimeout(timer.current);
      say({ tone: "ok", text: words.ok });
      if (my === turn.current) timer.current = window.setTimeout(() => say(null), 2600);
      return r;
    } catch (e) {
      if (my === turn.current) clearTimeout(timer.current);
      say({ tone: "bad", text: `${words.fail}: ${reason(e)}` });
      return null;
    } finally {
      if (my === turn.current) setBusy(false);
    }
  }, []);
  return { said, act, busy };
}

export type RowSave = (patch: Partial<SettingsPatch>) => Promise<Settings | null>;
/** after — чего ещё ждать до «Сохранено»: показанное должно совпасть с сохранённым раньше, чем строка снова примет правку. */
export function useRowSave(onSaved?: (s: Settings) => void, after?: () => Promise<void>) {
  const { said, act, busy } = useRowAct();
  const save: RowSave = useCallback(
    (patch) =>
      act(
        async () => {
          const s = await saveSettings(patch);
          onSaved?.(s);
          await after?.();
          return s;
        },
        { wait: "Сохраняю…", ok: "Сохранено", fail: "Не сохранилось" },
      ),
    [act, onSaved, after],
  );
  return { said, save, busy };
}

/** Строка ответа стоит всегда и только меняет текст: появившуюся вместе с текстом экранный диктор пропустил бы. */
export function RowStatus({ said }: { said: Said | null }) {
  return (
    <span className={`set-said ${said ? `is-${said.tone}` : ""}`} aria-live="polite">
      {said?.text}
    </span>
  );
}
