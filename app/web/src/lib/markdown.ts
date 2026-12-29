// Markdown в HTML: свои файлы, ответы модели, чужие тексты из истории. Результат уходит в innerHTML панели, поэтому всё, что
// пришло из текста, экранируется здесь. Без DOM: core/checks/markdown.ts гоняет эту же отрисовку на разметке с обходом.
import { Marked, Renderer, Tokenizer } from "marked";
import { codePath, escapeHtml as escape, hrefPath, lookOf, splitPaths } from "./filetext.ts";
import type { DiskFile } from "../../../core/view-rules.ts";

/** Что панель знает о тексте: какой путь ведёт к настоящему файлу, адрес картинки, подсветка. Не дано — пути остаются текстом. */
export interface MdOptions {
  file?: (raw: string) => DiskFile | undefined;
  picture?: (f: DiskFile) => string;
  /** Файл уже стоит в разговоре карточкой: картинкой в тексте он второй раз не рисуется. */
  attached?: (f: DiskFile) => boolean;
  /** Раскрашенная разметка кода; null — языка нет, код останется без цвета. */
  color?: (code: string, lang: string) => string | null;
}
export interface MdResult {
  html: string;
  /** Всё, что похоже на путь. */
  paths: Set<string>;
  /** Настоящие файлы, по порядку в тексте. */
  files: Map<string, DiskFile>;
  /** Из них уже стоят в тексте картинкой. */
  shown: Set<string>;
}

/** Один разбор текста. marked синхронный, поэтому его отрисовка пишет в общую запись. until — когда разбор пора бросить. */
let pass: Omit<MdResult, "html"> & MdOptions & { inLink: boolean; until: number };

/** Столько мс разбор держит окно; дальше текст показывается как есть. */
const PATIENCE = 1500;
const LATE = new Error("Разметка не разобралась вовремя");
/** Зовётся на каждом шаге разбора; false — пусть шаг делает сам marked. */
function hurry(): false {
  if (performance.now() > pass.until) throw LATE;
  return false;
}
/**
 * Пару звёздочке, подчёркиванию и тильде marked ищет до конца абзаца, и строка из тысяч незакрытых вешала бы окно на минуту.
 * Дальше стольких знаков пара не ищется. Перед ними остаётся немного прежнего текста: по нему видно длину ряда звёздочек.
 */
const NEAR = 3000, BEFORE = 64;
function near(src: string, masked: string): [string, string] {
  if (src.length <= NEAR) return [src, masked];
  const at = masked.length - src.length;
  return [src.slice(0, NEAR), masked.slice(Math.max(0, at - BEFORE), at + NEAR)];
}

function fileAt(raw: string): DiskFile | undefined {
  pass.paths.add(raw);
  const f = pass.file?.(raw);
  if (f) pass.files.set(f.path, f);
  return f;
}
const attrs = (f: DiskFile) => `role="button" tabindex="0" data-file="${escape(f.path)}"${f.line ? ` data-line="${f.line}"` : ""} title="${escape(f.path)}"`;
/**
 * Файл в тексте. Код и заметки — ссылкой, как написано: рядом с ними важен путь и строка. Остальное — чипом со значком и
 * именем (label — своя подпись вместо имени).
 */
function fileLink(f: DiskFile, inner: string, label?: string): string {
  const look = lookOf(f);
  if (look === "code" || f.line) return `<a class="md-file" ${attrs(f)}>${label ?? inner}</a>`;
  return `<a class="md-file md-chip" data-look="${look}" ${attrs(f)}>${label ?? escape(f.name)}</a>`;
}
/** Обычный текст: готовые сущности (&nbsp;, &lt;) в Markdown законны и остаются собой, остальное экранируется. */
const escapeText = (s: string) => escape(s).replace(/&amp;(#\d{1,7}|#x[\da-f]{1,6}|\w+);/gi, "&$1;");

// Подпись ссылки собирается из токенов, а не из сырого текста: иначе HTML внутри [...] уходит в
// разметку как есть (проверено: <img onerror> проходил). Картинки из сети — текстом, без запросов наружу.
const md = new Marked({
  gfm: true,
  breaks: false,
  tokenizer: {
    // Первый зовётся на каждом блоке, второй — на каждом куске строки
    space: hurry,
    escape: hurry,
    emStrong(src, masked, before) {
      return Tokenizer.prototype.emStrong.call(this, ...near(src, masked), before);
    },
    del(src, masked, before) {
      return Tokenizer.prototype.del.call(this, ...near(src, masked), before);
    },
  },
  renderer: {
    html({ text }) {
      return escape(text);
    },
    // Своя отрисовка обязательна: после строчного <code>, <kbd>, <pre> marked помечает текст escaped и отдаёт его сырым,
    // считая HTML разрешённым. Пометке не верим никогда.
    text(token) {
      if ("tokens" in token && token.tokens) return this.parser.parseInline(token.tokens);
      if (pass.inLink) return escapeText(token.text);
      return splitPaths(token.text)
        .map((p) => {
          const f = p.path ? fileAt(p.text) : undefined;
          return f ? fileLink(f, escapeText(p.text)) : escapeText(p.text);
        })
        .join("");
    },
    codespan({ text }) {
      const code = `<code>${escape(text)}</code>`;
      const raw = pass.inLink ? null : codePath(text);
      const f = raw ? fileAt(raw) : undefined;
      return f ? fileLink(f, code) : code;
    },
    code({ text, lang }) {
      const name = (lang ?? "").trim().split(/\s/)[0]!;
      const body = (name && text.length < 50_000 && pass.color?.(text, name)) || escape(text);
      return `<div class="md-code"><button type="button" class="md-copy" data-copy aria-label="Скопировать код">Скопировать</button><pre><code>${body}</code></pre></div>`;
    },
    // Обёртка прокручивает широкую таблицу вбок, сама таблица остаётся таблицей. Широкая — где есть длинный текст: короткие
    // ячейки помещаются в экран целиком, и последний столбец не прячется за краем
    table(token) {
      const wide = token.rows.some((r) => r.some((c) => c.text.length > 30));
      return `<div class="md-table${wide ? " is-wide" : ""}">${Renderer.prototype.table.call(this, token)}</div>`;
    },
    link({ href, tokens, text }) {
      const was = pass.inLink;
      pass.inLink = true;
      const inner = this.parser.parseInline(tokens);
      pass.inLink = was;
      if (/^#\/[\w/%:-]*$/.test(href)) return `<a class="md-int" href="${escape(href)}">${inner}</a>`;
      if (/^https?:\/\//.test(href)) return `<a href="${escape(href)}" target="_blank" rel="noreferrer">${inner}</a>`;
      const raw = hrefPath(href);
      const f = raw ? fileAt(raw) : undefined;
      if (!f) return `<span class="md-ref">${inner}</span>`;
      // Подпись — тот же путь («[shots/a.png](shots/a.png)»): чипу хватит имени
      return /[\\/]/.test(text) && codePath(text.replace(/^`|`$/g, "")) ? fileLink(f, inner) : fileLink(f, inner, inner);
    },
    image({ href, text }) {
      const raw = hrefPath(href);
      const f = raw ? fileAt(raw) : undefined;
      if (!f) return `<span class="md-img">[изображение${text ? `: ${escape(text)}` : ""}]</span>`;
      if (pass.picture && (f.kind === "image" || f.kind === "svg") && !pass.attached?.(f)) {
        pass.shown.add(f.path);
        return `<img class="md-shot" ${attrs(f)} src="${escape(pass.picture(f))}" alt="${escape(text || f.name)}" loading="lazy">`;
      }
      return fileLink(f, escape(text || f.name), text ? escape(text) : undefined);
    },
  },
});

/** Голые адреса панели из ответов Джарвиса — в короткие ссылки: «(#/s/uuid)» → «сессия ↗». */
const LABEL: Record<string, string> = { s: "сессия", r: "запуск", p: "проект" };
export function linkify(src: string): string {
  // Не трогаем адрес внутри готовой markdown-ссылки «[текст](#/s/…)»: перед «(» там стоит «]».
  // «Запуск #/r/…» — слово перед адресом уже называет его: ссылкой становится оно, а не «Запуск запуск ↗».
  return src
    .replace(/(?<![(\[\]\w`])\(?(#\/(s|r|p)\/[\w%:-]+)\)?/g, (_m, href: string, k: string) => ` [${LABEL[k]} ↗](${href})`)
    .replace(/(^|[^\p{L}])(сессия|запуск|проект)\s+\[\2 ↗\]/giu, "$1[$2 ↗]");
}

export function parseMarkdown(source: string, o: MdOptions = {}): MdResult {
  pass = { ...o, paths: new Set(), files: new Map(), shown: new Set(), inLink: false, until: performance.now() + PATIENCE };
  try {
    const html = md.parse(linkify(source), { async: false }) as string;
    return { html, paths: pass.paths, files: pass.files, shown: pass.shown };
  } catch (e) {
    // Разметка в тысячи уровней кончает стек раньше времени: разбирать её дальше тоже незачем
    if (e !== LATE && !(e instanceof RangeError)) throw e;
    return { html: `<p><em>Разметка слишком сложная: текст показан как есть.</em></p><pre class="md-asis">${escape(source)}</pre>`, paths: new Set(), files: new Map(), shown: new Set() };
  }
}
