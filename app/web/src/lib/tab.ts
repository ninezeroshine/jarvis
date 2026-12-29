// Вкладка браузера: «(2) Jarvis» и янтарная точка на значке, когда агенты ждут решения, — видно, не открывая панель.

const icon = document.querySelector<HTMLLinkElement>('link[rel="icon"]');
const calm = icon?.href ?? "";
// Тот же значок, что в index.html, с точкой в углу; тёмная кромка отделяет её от поля
const DOT = "%3Ccircle cx='24' cy='8' r='8' fill='%23111113'/%3E%3Ccircle cx='24' cy='8' r='6' fill='%23F5B14C'/%3E%3C/svg%3E";

export function markTab(waits: number) {
  document.title = waits ? `(${waits}) Jarvis` : "Jarvis";
  if (icon) icon.href = waits ? calm.replace("%3C/svg%3E", DOT) : calm;
}
