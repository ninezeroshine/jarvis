// Правила показа файлов, общие ядру и панели: виды, пределы, что можно странице в рамке и самой панели. Без Node и без DOM —
// модуль грузят обе стороны. Почему правила такие — docs/boundaries/security.md, раздел «Просмотр файлов».

export type ViewKind = "image" | "svg" | "video" | "audio" | "pdf" | "html" | "markdown" | "csv" | "json" | "text" | "other";
/** Файл на диске, который можно показать. line — строка из записи «файл:строка». */
export interface DiskFile {
  path: string;
  name: string;
  kind: ViewKind;
  size: number;
  mtime: number;
  line?: number;
}

/** Столько текста уходит на экран: дальше — начало файла и слова об этом. */
export const TEXT_SHOWN = 4 * 1024 * 1024;
/** Столько путей панель спрашивает за раз. */
export const ASK_MAX = 80;

const TEXT_KIND: Record<string, ViewKind> = { svg: "svg", html: "html", htm: "html", md: "markdown", markdown: "markdown", csv: "csv", tsv: "csv", json: "json" };
/** Вид текстового файла по расширению без точки или по имени. */
export const textKind = (name: string): ViewKind => TEXT_KIND[name.split(".").at(-1)!.toLowerCase()] ?? "text";

/**
 * Заголовки страницы в рамке и её соседей. Ей можно свои скрипты и стили, соседние файлы по билету (own) и библиотеки с
 * https. Источника у неё нет (sandbox); остальные адреса ядра, запросы fetch, формы и вложенные страницы закрыты.
 * web пустой — издалека: чужих адресов нет, и страница не сообщит наружу, что в ней написано.
 */
export const pageHeaders = (own = "", web: "https:" | "" = "https:") => ({
  "x-content-type-options": "nosniff",
  "content-security-policy": `sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' data: blob: ${web} ${own}; style-src 'unsafe-inline' ${web} ${own}; img-src data: blob: ${web} ${own}; font-src data: ${web} ${own}; media-src data: blob: ${web} ${own}; connect-src data: blob:; form-action 'none'; base-uri 'none'`,
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
});

/** Чем страница в рамке просит закрыть окно: нажатие Escape внутри рамки до панели само не доходит. */
export const FRAME_ESCAPE = "jarvis-view-escape";
/**
 * Чем страница говорит, что издалека открылась не вся: части из сети закрывает правило выше, а соседние файлы — билет, если
 * браузер не отдал из рамки его cookie. Запросы fetch закрыты и дома.
 */
export const FRAME_PARTLY = "jarvis-view-partly";
/** Пустой скрипт по билету: пришёл — билет из рамки действует, и упавшей части просто нет на диске. Такого файла у страницы быть не может. */
export const PART_PROBE = ".probe";
const FRAME_SCRIPT = `{
const say = (what) => parent.postMessage(what, "*");
addEventListener("keydown", (e) => { if (e.key === "Escape" && !e.defaultPrevented) say("${FRAME_ESCAPE}"); });
addEventListener("securitypolicyviolation", (e) => { if (e.effectiveDirective !== "connect-src" && /^https?:/.test(e.blockedURI)) say("${FRAME_PARTLY}"); });
let own = /^.*\\/api\\/files\\/site\\/\\w+\\//.exec(location.href)?.[0];
addEventListener("error", ({ target: t }) => {
  if (!own || !String(t.src || t.href).startsWith(own)) return;
  const probe = document.createElement("script");
  probe.src = own + "${PART_PROBE}";
  probe.onerror = () => say("${FRAME_PARTLY}");
  own = "";
  document.documentElement.append(probe);
}, true);
}`;
/** Страница для рамки: к ней добавлены только эти сигналы. Строка типа документа остаётся первой — без неё вид страницы изменился бы. */
export function framePage(html: string): string {
  const type = /^\uFEFF?\s*(?:<!--[\s\S]*?-->\s*)*<!doctype[^>]*>/i.exec(html)?.[0] ?? "";
  return `${type}<script>${FRAME_SCRIPT}</script>${html.slice(type.length)}`;
}

/**
 * Правила страницы панели — второй слой за экранированием текстов: скрипты только из сборки, встроенные скрипты, обработчики
 * в разметке и адреса javascript: не выполняются. Запросы, картинки, звук и видео — только свой адрес и данные из памяти
 * (blob: и data:): чужой текст в ленте не вынесет ничего наружу адресом картинки. В рамке — PDF из памяти и страницы
 * просмотрщика; уйти рамкой на другой адрес и встроить саму панель в чужую страницу нельзя. origin — проверенный адрес
 * самого ядра вместе со схемой. Правила одни для дома и издалека.
 */
export const panelCsp = (origin: string) =>
  [
    `script-src ${origin}/assets/`,
    `connect-src ${origin} blob: data:`,
    `img-src ${origin} blob: data:`,
    `media-src ${origin} blob:`,
    `worker-src ${origin}/assets/ ${origin}/sw.js`,
    `manifest-src ${origin}`,
    "object-src 'none'",
    "base-uri 'none'",
    `frame-src blob: ${origin}/api/files/site/ ${origin}/api/attachments/`,
    "frame-ancestors 'none'",
  ].join("; ");
