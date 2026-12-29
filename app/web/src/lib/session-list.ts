import { useMemo } from "react";
import { act, post } from "./control.ts";
import { useStore } from "./store.ts";

export function usePins() {
  const ids = useStore((s) => s.snap?.settings?.pinnedSessions);
  return useMemo(() => new Set(ids), [ids]);
}

export const setPin = (id: string, pinned: boolean) =>
  act(() => post(`/api/sessions/${encodeURIComponent(id)}/pin`, { pinned }), pinned ? "Не удалось закрепить сессию" : "Не удалось открепить сессию");
