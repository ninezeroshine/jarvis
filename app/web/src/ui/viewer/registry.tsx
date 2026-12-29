// Реестр видов: чем просмотрщик показывает файл. Новый вид — новый файл рядом и строка здесь; тяжёлый — через lazy, тогда его
// библиотека грузится, только когда такой файл открыли. Порядок важен: подходит первая строка.
import { lazy, type ComponentType } from "react";
import { extOf, lookOf } from "../../lib/filetext.ts";
import type { Shown, Source, ViewKind } from "../../lib/files.ts";
import { SoundView, VideoView } from "./Media.tsx";
import { PageView } from "./Page.tsx";
import { PdfView } from "./Pdf.tsx";
import { PictureView, SvgView } from "./Picture.tsx";
import { CodeView, CsvView, MarkdownView } from "./Text.tsx";

export interface ViewProps {
  f: Shown;
  source: Source;
  /** Перенос длинных строк — только у кода. */
  wrap: boolean;
  /** Показать не вышло: вместо вида встанет карточка файла с этими словами. */
  bad: (why: string) => void;
  /** Страница из рамки того же источника отдаёт окну клавиши и касания: Escape, листание. */
  adopt: (doc: Document) => void;
  /** false — снимок стоит рядом с открытым: только лёгкая копия, без кнопок и звука. */
  active: boolean;
  /** Снимок увеличен: лента миниатюр уступает ему место. */
  onZoom: (zoomed: boolean) => void;
}
export interface View {
  fits: (f: Shown) => boolean;
  /** Строкой — показать нечем: слова карточки. */
  Show: ComponentType<ViewProps> | string;
}

const kind = (k: ViewKind) => (f: Shown) => f.kind === k;
const ext = (re: RegExp) => (f: Shown) => re.test(extOf(f.name));
/** Документы Office ядро видит просто архивом: вид — по имени. */
const packed = (re: RegExp) => (f: Shown) => f.kind === "other" && re.test(extOf(f.name));

const VIEWS: readonly View[] = [
  { fits: ext(/^(stl|glb|3mf)$/), Show: lazy(() => import("./Model.tsx")) },
  { fits: (f) => lookOf(f) === "model", Show: "Такую 3D-модель панель не показывает: она умеет STL, GLB и 3MF." },
  { fits: kind("image"), Show: PictureView },
  { fits: kind("svg"), Show: SvgView },
  { fits: kind("video"), Show: VideoView },
  { fits: kind("audio"), Show: SoundView },
  { fits: kind("pdf"), Show: PdfView },
  { fits: kind("html"), Show: PageView },
  { fits: kind("markdown"), Show: MarkdownView },
  { fits: kind("csv"), Show: CsvView },
  { fits: packed(/^docx$/), Show: lazy(() => import("./Docx.tsx")) },
  { fits: packed(/^xlsx$/), Show: lazy(() => import("./Sheet.tsx")) },
  { fits: kind("other"), Show: "Такой формат панель не показывает." },
];

/** Готовый вид файла; у текста его может и не быть — тогда только исходник. */
export const viewOf = (f: Shown): View | undefined => VIEWS.find((v) => v.fits(f));

const TEXTUAL: readonly ViewKind[] = ["svg", "html", "markdown", "csv", "json", "text"];
/** Файл — текст, его видно и как есть: страницу, таблицу, а то и модель (STL бывает текстом). */
export const isTextual = (f: Shown) => TEXTUAL.includes(f.kind);
export { CodeView };
