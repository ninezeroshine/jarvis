// Роли ядра в окнах запуска и на вкладках: с какой модели начинать и что сейчас выбрано у ведущего. Правила выбора без
// React — lib/tierpick.ts. Ядро до ролей поля roles не шлёт: тогда работают прежние настройки.
import { useMemo } from "react";
import type { LeadView, ModelOption, RoleId, Settings } from "./types.ts";
import { useStore } from "./store.ts";
import { leadPick, planStart, roleStart, type RoleStart } from "./tierpick.ts";

/** Название основной программы владельца; пусто — не выбрана, выключена или ядро её не назвало. */
export const useMainTitle = (): string =>
  useStore((s) => {
    const st = s.snap?.settings;
    return (st?.mainEngine && st.engineList?.find((e) => e.id === st.mainEngine && e.on)?.title) || "";
  });

/** С чего начинает окно, пока владелец не выбрал в нём сам. */
export function useRoleStart(id: RoleId, models: readonly ModelOption[]): RoleStart {
  const role = useStore((s) => s.snap?.roles?.find((r) => r.id === id));
  const old = useStore((s) => s.snap?.settings);
  const main = useMainTitle();
  return useMemo(() => {
    const start = (id === "plan" ? planStart : roleStart)(models, role, main);
    return role || id === "helper" ? start : { ...start, effort: old?.workerEffort ?? "", fallbacks: old?.jarvisFallbacks ?? [] };
  }, [models, role, main, id, old]);
}

/** Модель, мышление и резервы вкладки. settings — настройки Джарвиса, которые экран получил мимо снимка: без него выбор — из них. */
export function useLeadPick(lead: LeadView | null | undefined, senior: boolean, settings?: Settings | null) {
  const snap = useStore((s) => s.snap?.settings);
  const role = useStore((s) => s.snap?.roles?.find((r) => r.id === "lead")?.pick);
  return senior ? leadPick(lead, role, snap ?? settings ?? undefined) : leadPick(lead, undefined, undefined);
}
