// Плашка действий над выделенным текстом в ленте: какие действия есть, текст цитаты и сообщения, предел длины,
// место плашки у выделения. Без DOM — проверяется в core/check.ts. Разметка, слушатели и отправка — ui/SelectionBar.tsx.
// Новое действие — одна запись в SELECTION_ACTIONS.
import type { IconKey } from "./menu.ts";

/**
 * Цитата markdown: каждая строка с «> », пустая — «>», чтобы абзацы остались одной цитатой. Пустые строки по краям
 * снимаются, отступ первой строки (код, вложенный список) остаётся.
 */
export const quoteText = (text: string) =>
  text
    .replace(/^\s*\n/, "")
    .trimEnd()
    .split(/\r?\n/)
    .map((l) => (l.trim() ? `> ${l}` : ">"))
    .join("\n");

/**
 * Предел выделения для цитаты и «Объясни проще». Сообщение владельца ядро принимает до 20 000 знаков (`MESSAGE_MAX`,
 * core/control.ts), цитата добавляет «> » к каждой строке, а в поле уже может быть набран текст. Копировать можно любое.
 */
export const QUOTE_MAX = 6000;

export interface SelectionAction {
  id: string;
  label: string;
  icon: IconKey;
  /** reply — цитата в поле ввода этой ленты; send — сразу сообщением в этот разговор; copy — в буфер обмена. */
  does: "reply" | "send" | "copy";
  /** Текст, который действие вставит, отправит или скопирует. */
  text: (sel: string) => string;
}

export const SELECTION_ACTIONS: SelectionAction[] = [
  { id: "reply", label: "Ответить", icon: "quote", does: "reply", text: quoteText },
  { id: "explain", label: "Объясни проще", icon: "ask", does: "send", text: (s) => `${quoteText(s)}\n\nОбъясни простыми словами, что здесь имеется в виду.` },
  { id: "copy", label: "Копировать", icon: "copy", does: "copy", text: (s) => s },
];

/** Действие на плашке: off — почему кнопка не работает (словами, для подписи). */
export interface ActionSlot {
  action: SelectionAction;
  off?: string;
}

/** Слишком длинно для цитаты — словами; иначе null. */
export function tooLong(sel: string): string | null {
  return sel.length > QUOTE_MAX ? `Выделено ${sel.length} знаков, для цитаты — до ${QUOTE_MAX}. Выдели меньше или скопируй` : null;
}

/**
 * Набор действий по месту выделения: reply — у этой ленты есть поле ввода того же разговора на экране.
 * Без поля остаётся только «Копировать». Длинное выделение не обрезается: цитата и отправка выключены со словами.
 */
export function selectionActions(sel: string, where: { reply: boolean }): ActionSlot[] {
  const long = tooLong(sel);
  return SELECTION_ACTIONS.filter((a) => a.does === "copy" || where.reply).map((a) => (a.does !== "copy" && long ? { action: a, off: long } : { action: a }));
}

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/**
 * Место плашки w×h у выделения. whole — рамка всего выделения, end — строка, где выделение кончилось,
 * view — видимая часть ленты (пересечение её прокрутки с окном). Выделение целиком вне view — null: плашка прячется.
 * Порядок: над выделением, под ним, а если выделение выше окна — над или под строкой конца. По горизонтали — по центру
 * опорной рамки, у края окна прижимается внутрь, не ближе margin.
 */
export function placeBar(p: { whole: Box; end: Box; view: Box; w: number; h: number; vw: number; vh: number; gap?: number; margin?: number }) {
  const m = p.margin ?? 8;
  const gap = p.gap ?? 8;
  const v = p.view;
  const seen = (b: Box) => b.bottom > v.top && b.top < v.bottom && b.right > v.left && b.left < v.right;
  if (!seen(p.whole)) return null;
  const topLimit = Math.max(m, v.top);
  const bottomLimit = Math.min(p.vh - m, v.bottom);
  const above = (b: Box) => b.top - gap - p.h >= topLimit;
  const below = (b: Box) => b.bottom + gap + p.h <= bottomLimit;
  let anchor = p.whole;
  let side: "above" | "below";
  if (above(p.whole)) side = "above";
  else if (below(p.whole)) side = "below";
  else {
    anchor = p.end;
    side = below(p.end) ? "below" : "above";
  }
  const top = side === "above" ? Math.max(topLimit, anchor.top - gap - p.h) : Math.min(bottomLimit - p.h, anchor.bottom + gap);
  const center = (anchor.left + anchor.right) / 2;
  const left = Math.max(m, Math.min(center - p.w / 2, p.vw - m - p.w));
  return { left, top, side };
}
