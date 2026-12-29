// Телефон: признак раскладки и видимая часть экрана. Стили телефона — styles/phone.css, условие в нём то же, что PHONE.

/** Узкий экран или телефон на боку: там ширина как у планшета, а высоты нет. Окно на компьютере сюда по высоте не попадает. */
export const PHONE = "(max-width: 760px), (max-height: 500px) and (pointer: coarse)";

/** Пишут экранной клавиатурой: фокус поля поднимает её на пол-экрана, а Shift+Enter на ней нет. */
export const touch = () => matchMedia("(pointer: coarse)").matches;
/** Подсказка о клавишах и настройках Windows: на телефоне нет ни того, ни другого, там — other или ничего. */
export const atDesk = (text: string, other = "") => (touch() ? other : text);

/** Клавиатура ниже не бывает; меньшая разница — это спрятавшаяся адресная строка. */
const KEYBOARD_MIN = 120;

const typing = () => {
  const el = document.activeElement;
  return el instanceof HTMLTextAreaElement || (el instanceof HTMLInputElement && !/^(button|checkbox|radio|range|file)$/.test(el.type)) || (el instanceof HTMLElement && el.isContentEditable);
};

/**
 * Видимая часть экрана — в --vh и --vt, открытая клавиатура — в data-kb у корня. Android ужимает под клавиатуру саму
 * страницу (interactive-widget в index.html), iPhone оставляет её прежней и сдвигает видимую часть: visualViewport верен в обоих.
 */
export function watchScreen(): void {
  const v = window.visualViewport;
  if (!v || !touch()) return;
  const root = document.documentElement;
  let width = 0;
  let full = 0;
  const fit = () => {
    if (v.scale > 1.01) return; // страницу увеличили пальцами: раскладка под лупой не меняется
    if (window.innerWidth !== width) {
      width = window.innerWidth;
      full = 0;
    }
    full = Math.max(full, v.height, window.innerHeight);
    root.style.setProperty("--vh", `${Math.round(v.height)}px`);
    root.style.setProperty("--vt", `${Math.round(v.offsetTop)}px`);
    root.toggleAttribute("data-kb", typing() && full - v.height > KEYBOARD_MIN);
  };
  fit();
  v.addEventListener("resize", fit);
  v.addEventListener("scroll", fit);
  document.addEventListener("focusin", fit);
  document.addEventListener("focusout", () => requestAnimationFrame(fit));
}
