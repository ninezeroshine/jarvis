// Markdown своих файлов и ответов модели. Разбор и экранирование — lib/markdown.ts.
// Путь к файлу становится чипом или ссылкой в просмотрщик, когда ядро подтвердило, что такой файл есть и его можно показать;
// от какого места считать относительные пути, говорит FileScope вокруг текста.
import { memo, useContext, useMemo, type KeyboardEvent, type MouseEvent } from "react";
import { Feed, diskPicture, knownFile, shotKind, useFileScope, useHljs, useKnownFiles, type DiskFile, type Source } from "../lib/files.ts";
import { parseMarkdown } from "../lib/markdown.ts";
import { fileMenuProps } from "./ContextMenu.tsx";
import { FileThumb } from "./FileThumb.tsx";

const THUMBS = 6;
const WITH_THUMB: readonly string[] = ["image", "svg", "video", "pdf"];
/** Блок кода с названным языком: без него подсветку грузить незачем. */
const HAS_CODE = /^\s*(```|~~~)\s*\w/m;

/** shots — под текстом миниатюры картинок, видео и PDF, которые он называет: ответ о сделанном показывает сделанное. */
export const Markdown = memo(function Markdown({ source, className, shots }: { source: string; className?: string; shots?: boolean }) {
  const scope = useFileScope();
  const feed = useContext(Feed);
  const hljs = useHljs(HAS_CODE.test(source));
  const render = () =>
    parseMarkdown(source, {
      file: (raw) => knownFile(scope, raw),
      picture: (f) => diskPicture(f, scope),
      attached: (f) => feed.paths.has(f.path),
      color: (code, lang) => (hljs?.getLanguage(lang) ? hljs.highlight(code, { language: lang }).value : null),
    });
  const first = useMemo(render, [source, scope, feed, hljs]); // eslint-disable-line react-hooks/exhaustive-deps
  const paths = useMemo(() => [...first.paths], [first]);
  const known = useKnownFiles(scope, paths);
  // Второй разбор — только когда ядро ответило именно про эти пути
  const hits = useMemo(() => paths.map((p) => knownFile(scope, p)?.mtime ?? "").join(), [paths, scope, known]); // eslint-disable-line react-hooks/exhaustive-deps
  const { html, files, shown } = useMemo(() => (/\d/.test(hits) ? render() : first), [first, hits]); // eslint-disable-line react-hooks/exhaustive-deps
  const media = shots ? [...files.values()].filter((f) => WITH_THUMB.includes(f.kind) && !shown.has(f.path) && !feed.paths.has(f.path)) : [];
  const sourceOf = (f: DiskFile, line?: number): Source => ({ from: "disk", path: f.path, scope, line, kind: shotKind(f.kind), mtime: f.mtime });

  const open = (el: Element) => {
    const at = el.closest<HTMLElement>("[data-file]"), raw = at?.dataset.file ?? "", f = files.get(raw);
    const line = at?.dataset.line ? Number(at.dataset.line) : undefined;
    if (at) feed.open(f ? sourceOf(f, line) : { from: "disk", path: raw, scope, line });
    return !!at;
  };
  const menu = fileMenuProps((el) => {
    const f = files.get(el.closest<HTMLElement>("[data-file]")?.dataset.file ?? "");
    return f && { ...f, scope };
  });
  const onClick = (e: MouseEvent<HTMLElement>) => {
    const copy = (e.target as Element).closest<HTMLElement>("[data-copy]");
    if (copy) {
      const say = (t: string) => {
        copy.textContent = t;
        setTimeout(() => (copy.textContent = "Скопировать"), 1400);
      };
      const code = copy.parentElement?.querySelector("code")?.textContent ?? "";
      return void navigator.clipboard.writeText(code).then(() => say("Скопировано"), () => say("Не вышло"));
    }
    // Выделяли текст поверх пути — это не клик по нему
    if (window.getSelection()?.isCollapsed !== false) open(e.target as Element);
  };
  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if ((e.key === "Enter" || e.key === " ") && open(e.target as Element)) e.preventDefault();
    else menu.onKeyDown(e);
  };
  return (
    <>
      <div className={`prose ${className ?? ""}`} {...menu} onClick={onClick} onKeyDown={onKeyDown} dangerouslySetInnerHTML={{ __html: html }} />
      {media.length > 0 && (
        <ul className="fthumbs" aria-label="Файлы из ответа">
          {media.slice(0, THUMBS).map((f) => (
            <FileThumb key={`${f.path}${f.mtime}`} f={f} scope={scope} onOpen={() => feed.open(sourceOf(f))} />
          ))}
          {media.length > THUMBS && <li className="fthumbs-more faint">и ещё {media.length - THUMBS} — по ссылкам в тексте</li>}
        </ul>
      )}
    </>
  );
});
