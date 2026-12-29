// Снимок открывается из своей миниатюры: вырастает с того места, где его нажали, и раскрывает обрезанное.

let tapped: { box: DOMRect; round: number; at: number } | undefined;
/** Запомнить миниатюру под каждым нажатием. Открыли из меню или не со снимка — окно просто проявится. */
export function watchTaps(): () => void {
  const onClick = (e: MouseEvent) => {
    const at = e.target as Element, el = at.closest("img, video") ?? at.closest("button")?.querySelector("img, video");
    tapped = el ? { box: el.getBoundingClientRect(), round: parseFloat(getComputedStyle(el.parentElement!).borderRadius) || 0, at: performance.now() } : undefined;
  };
  document.addEventListener("click", onClick, true);
  return () => document.removeEventListener("click", onClick, true);
}

export const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
/** Ждать снимок дольше незачем: окно уже на экране. */
const LATE = 700;

/** el — снимок на своём месте, box — окно, которое иначе обрезало бы его на пути. */
export function grow(el: HTMLElement, box: HTMLElement): void {
  const a = tapped;
  tapped = undefined;
  const b = el.getBoundingClientRect();
  if (!a || !a.box.width || !b.width || performance.now() - a.at > LATE || calm()) return;
  const k = Math.max(a.box.width / b.width, a.box.height / b.height);
  const x = a.box.left + a.box.width / 2 - (b.left + b.width / 2), y = a.box.top + a.box.height / 2 - (b.top + b.height / 2);
  const cut = (had: number, all: number) => `${Math.max(0, (1 - had / (all * k)) * 50).toFixed(2)}%`;
  box.style.overflow = "visible";
  const done = () => void (box.style.overflow = "");
  el.animate(
    [
      { transform: `translate(${x}px, ${y}px) scale(${k})`, clipPath: `inset(${cut(a.box.height, b.height)} ${cut(a.box.width, b.width)} round ${a.round / k}px)` },
      { transform: "none", clipPath: "inset(0% 0% round 0px)" },
    ],
    { duration: 300, easing: "cubic-bezier(0.22, 1, 0.36, 1)" },
  ).finished.then(done, done);
}
