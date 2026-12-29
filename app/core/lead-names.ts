// Чей запуск, как зовут ведущего и где его вкладка. Одно и то же нужно панели и ядру (core/news.ts), поэтому здесь нет ничего,
// чего не поймёт браузер.

/** Id старшего ведущего — Джарвиса. Журнал запуска без поля lead — его. */
export const SENIOR = "jarvis";
/** Чей запуск: у журнала без поля — Джарвиса. */
export const leadOf = (r: { lead?: string }) => r.lead || SENIOR;
/** Вкладка ведущего: Джарвис — #/, помощник — #/a/<id>; at — шаг разговора. */
export const leadHref = (id: string, at?: string) => (id === SENIOR ? "#/" : `#/a/${encodeURIComponent(id)}`) + (at ? `?at=${encodeURIComponent(at)}` : "");
/**
 * Имя ведущего для подписей. Закрытого помощника в снимке нет, а его запуски и карточки ещё могут быть в списке:
 * тогда «закрытый помощник» — честнее, чем приписать их Джарвису. leads null — снимка ещё нет: закрыт ли он, неизвестно.
 */
export function leadName(id: string, leads: readonly { id: string; name: string }[] | null): string {
  return leads?.find((l) => l.id === id)?.name ?? (id === SENIOR ? "Джарвис" : leads ? "закрытый помощник" : "Помощник");
}
