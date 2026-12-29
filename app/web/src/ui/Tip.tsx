// Подсказка по наведению и фокусу с клавиатуры — одна на всю панель. Текст элемент называет сам: data-tip; сторона —
// вверх, data-tip-below — вниз, data-tip-right — вправо, data-tip-end — по правому краю элемента. Слой верхний (popover),
// место считается по экрану: подсказку не режут прокручиваемые списки, край окна и соседние слои.
import { useEffect, useRef } from "react";

const GAP = 8;
const EDGE = 8;

export function TipLayer() {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const tip = box.current!;
    let on: HTMLElement | null = null;
    const hide = () => {
      if (!on) return;
      on = null;
      watch.disconnect();
      tip.hidePopover();
    };
    // Подпись сменилась или пропала, пока подсказка открыта (меню раскрылось, счёт обновился)
    const watch = new MutationObserver(() => (on?.dataset.tip ? place(on) : hide()));
    const place = (el: HTMLElement) => {
      tip.textContent = el.dataset.tip!;
      const r = el.getBoundingClientRect();
      const w = tip.offsetWidth, h = tip.offsetHeight;
      const right = el.dataset.tipRight !== undefined && r.right + GAP + w + EDGE <= innerWidth;
      const fitsUp = r.top - GAP - h >= EDGE, fitsDown = r.bottom + GAP + h <= innerHeight - EDGE;
      const down = el.dataset.tipBelow !== undefined ? fitsDown || !fitsUp : !fitsUp;
      const x = right ? r.right + GAP : el.dataset.tipEnd !== undefined ? r.right - w : r.left + (r.width - w) / 2;
      const y = right ? r.top + (r.height - h) / 2 : down ? r.bottom + GAP : r.top - GAP - h;
      tip.style.left = `${Math.max(EDGE, Math.min(innerWidth - w - EDGE, x))}px`;
      tip.style.top = `${Math.max(EDGE, Math.min(innerHeight - h - EDGE, y))}px`;
    };
    const show = (target: EventTarget | null) => {
      const el = target instanceof Element ? target.closest<HTMLElement>("[data-tip]") : null;
      if (el === on) return;
      hide();
      if (!el?.dataset.tip) return;
      on = el;
      tip.showPopover();
      place(el);
      watch.observe(el, { attributes: true, attributeFilter: ["data-tip"] });
    };
    const over = (e: PointerEvent) => e.pointerType === "mouse" && show(e.target);
    const focus = (e: FocusEvent) => (e.target as Element).matches(":focus-visible") && show(e.target);
    const key = (e: KeyboardEvent) => e.key === "Escape" && hide();
    document.addEventListener("pointerover", over);
    document.documentElement.addEventListener("pointerleave", hide);
    document.addEventListener("focusin", focus);
    document.addEventListener("focusout", hide);
    // Нажали — подсказка своё сказала: дальше на её месте меню или другой экран
    document.addEventListener("pointerdown", hide, true);
    document.addEventListener("scroll", hide, true);
    document.addEventListener("keydown", key, true);
    return () => {
      hide();
      document.removeEventListener("pointerover", over);
      document.documentElement.removeEventListener("pointerleave", hide);
      document.removeEventListener("focusin", focus);
      document.removeEventListener("focusout", hide);
      document.removeEventListener("pointerdown", hide, true);
      document.removeEventListener("scroll", hide, true);
      document.removeEventListener("keydown", key, true);
    };
  }, []);
  // Экранному диктору не нужна: у кнопок-значков есть свои aria-label
  return <div ref={box} className="tip" popover="manual" aria-hidden />;
}
