// Имена подписок для карточек, меню и подписей: id программы → как подписку зовёт человек. Имя даёт ядро, и у выключенной
// программы тоже: «Какие у тебя подписки?» спрашивают раньше, чем хоть одна включена.
import { useMemo } from "react";
import type { Settings } from "../../lib/types.ts";

export function useNames({ engineList }: Settings): Record<string, string> {
  return useMemo(() => Object.fromEntries((engineList ?? []).map((e) => [e.id, e.name ?? e.title])), [engineList]);
}
