// Markdown своих файлов и ответов модели. Сырой HTML экранируется: в истории бывает что угодно.
import { Marked } from "marked";
import { memo, useMemo } from "react";

const escape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

// Подпись ссылки собирается из токенов, а не из сырого текста: иначе HTML внутри [...] уходит в
// разметку как есть (проверено: <img onerror> проходил). Картинки — текстом, без запросов наружу.
const md = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html({ text }) {
      return escape(text);
    },
    link({ href, tokens }) {
      const inner = this.parser.parseInline(tokens);
      if (/^#\/[\w/%:-]*$/.test(href)) return `<a class="md-int" href="${escape(href)}">${inner}</a>`;
      return /^https?:\/\//.test(href) ? `<a href="${escape(href)}" target="_blank" rel="noreferrer">${inner}</a>` : `<span class="md-ref">${inner}</span>`;
    },
    image({ text }) {
      return `<span class="md-img">[изображение${text ? `: ${escape(text)}` : ""}]</span>`;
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

export const Markdown = memo(function Markdown({ source, className }: { source: string; className?: string }) {
  const html = useMemo(() => md.parse(linkify(source), { async: false }) as string, [source]);
  return <div className={`prose ${className ?? ""}`} dangerouslySetInnerHTML={{ __html: html }} />;
});
