// Файлы, которые агент приложил к ответу (show_files): картинки и видео — рядами в своих пропорциях, остальное — списком. Карточка
// помнит файл таким, каким его показали; что с ним стало, спрашивает у ядра (useFilesNow в lib/files.ts). Имя, вид, вес и
// путь снимка — в просмотрщике и в меню: в ленте стоит только он сам и подпись агента.
import { useContext, useState, type CSSProperties } from "react";
import type { ShownFile } from "../../lib/types.ts";
import { sizeText } from "../../lib/attachments.ts";
import { Feed, changed, scopeOf, shotKind, useFilesNow, type FileNow } from "../../lib/files.ts";
import { kindWord, lookOf } from "../../lib/filetext.ts";
import { PHONE } from "../../lib/phone.ts";
import { useStore } from "../../lib/store.ts";
import { MenuButton, fileMenuProps } from "../ContextMenu.tsx";
import { FilePic } from "../FileThumb.tsx";
import { useMedia } from "../primitives.tsx";
import { cardSource } from "./gallery.ts";
import { rowsOf } from "./rows.ts";

const flat = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
const inside = (file: string, dir: string) => flat(file).startsWith(`${flat(dir)}/`);
/** Снимков видно сразу; на последнем — сколько ещё в галерее. */
const SHOTS = 6;
/** Строк списка; дальше — «ещё N». */
const ROWS = 5;

/** item — запись ленты; via — исполнитель, чьи это файлы, когда карточки стоят в ленте ведущего. */
export function FileCards({ files, runId, item, via }: { files: ShownFile[]; runId: string; item: string; via?: string }) {
  const scope = scopeOf({ runId, via });
  const run = useStore((s) => s.snap?.runs.find((r) => r.id === via) ?? s.snap?.runs.find((r) => r.id === runId));
  const project = useStore((s) => s.snap?.projects.find((p) => p.id === run?.projectId)?.path);
  const now = useFilesNow(files, scope, run?.status);
  const [all, setAll] = useState(false);
  const own = [run?.cwd, project].filter((d) => !!d) as string[];
  const outside = (f: ShownFile) => own.length > 0 && !own.some((d) => inside(f.path, d));
  const card = (f: ShownFile, more = 0) => ({ f, scope, item, now: now.get(f.path), outside: outside(f), more });
  const shots = files.filter((f) => shotKind(f.kind)), rows = files.filter((f) => !shotKind(f.kind));
  const listed = all || rows.length <= ROWS ? rows : rows.slice(0, ROWS - 1);
  const phone = useMedia(PHONE), narrow = useContext(Feed).compact || phone;
  // У старых записей и у видео размера нет: он узнаётся, когда снимок загрузился
  const [seen, setSeen] = useState<Record<string, number>>({});
  const faces = shots.slice(0, SHOTS);
  const ratios = faces.map((f) => seen[f.path] ?? within(f.width && f.height ? f.width / f.height : 4 / 3));
  // Доля ряда — это около 90 px в ленте телефона и 120 px на компьютере
  const lines = narrow ? rowsOf(ratios, faces.length < 3 ? 2 : 2.8, 0.27) : rowsOf(ratios, 4.4, 0.15);
  const places = lines.flatMap((line, n) => line.map((ar, k) => ({ ar, starts: n > 0 && k === 0, style: { "--ar": ar, "--sum": line.reduce((a, b) => a + b, 0), "--gaps": line.length - 1 } as CSSProperties })));
  return (
    <div className="fcards">
      {shots.length > 0 && (
        <ul className={`fshots ${shots.length === 1 ? "is-one" : ""}`} aria-label="Картинки и видео от агента">
          {faces.flatMap((f, at) => {
            const { ar, starts, style } = places[at]!;
            const onRatio = (r: number) => Math.abs(within(r) - ar) > 0.02 && setSeen((s) => ({ ...s, [f.path]: within(r) }));
            return [
              starts && <li key={at} className="fshots-br" aria-hidden />,
              <Shot key={f.path} {...card(f, at === SHOTS - 1 ? shots.length - at : 0)} style={style} onRatio={onRatio} />,
            ];
          })}
        </ul>
      )}
      {rows.length > 0 && (
        <ul className="frows" aria-label="Файлы от агента">
          {listed.map((f) => (
            <Row key={f.path} {...card(f)} />
          ))}
          {listed.length < rows.length && (
            <li>
              <button type="button" className="frows-more" onClick={() => setAll(true)}>
                ещё {rows.length - listed.length}
              </button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

const MISS = { gone: "файла уже нет", busy: "не читается", closed: "панель его не открывает" };

interface CardProps {
  f: ShownFile;
  scope: string;
  item: string;
  now?: FileNow;
  outside: boolean;
  /** Сколько снимков, считая этот, осталось за ним: видны они в галерее. */
  more: number;
}
/** Что стало с файлом и что с ним делать — одинаково для снимка и строки. */
function useCard({ f, scope, item, now, outside }: CardProps) {
  const feed = useContext(Feed);
  const miss = now && "miss" in now ? now : undefined;
  const file = now && "file" in now ? now.file : f;
  const was = { size: f.size, mtime: f.mtime };
  const open = () => feed.open(cardSource({ file: f, scope }), { item });
  const subject = { path: f.path, name: file.name, kind: file.kind, size: file.size, mtime: file.mtime, scope, was, miss: miss?.text, open };
  const marks = [miss ? MISS[miss.miss] : changed(file, was) && "изменён после ответа", outside && `из папки ${f.path.split(/[\\/]/).at(-2)}`].filter((x) => !!x);
  return { file, open, subject, gone: miss?.miss === "gone", missed: !!miss, mark: marks.join(" · "), title: miss?.text ?? f.path };
}

/** Уже и шире этого снимок в ряду не бывает: полоска на полэкрана или в палец шириной ничего не показала бы. */
const within = (ratio: number) => Math.min(2.2, Math.max(0.7, ratio));
function Shot({ style, onRatio, ...p }: CardProps & { style: CSSProperties; onRatio: (ratio: number) => void }) {
  const { f, more } = p;
  const { file, open, subject, gone, missed, mark, title } = useCard(p);
  return (
    <li className={`fshot ${missed ? "is-miss" : ""}`} style={style} {...fileMenuProps(() => subject)}>
      <button type="button" className="fshot-open" onClick={open} title={title} aria-label={more > 1 ? `Открыть галерею: ещё ${more}` : `Открыть ${f.caption ?? f.name}`}>
        <FilePic key={`${file.mtime}${gone}`} f={file} scope={p.scope} gone={gone} onRatio={onRatio} />
        {more > 1 && <span className="fshot-more num">ещё {more}</span>}
      </button>
      {more < 2 && (f.caption || mark) && (
        <span className="fshot-cap">
          {f.caption && <span>{f.caption}</span>}
          {mark && <span className="fmark">{mark}</span>}
        </span>
      )}
      <MenuButton kind="file" subject={subject} label={f.name} />
    </li>
  );
}

function Row(p: CardProps) {
  const { f, scope } = p;
  const { file, open, subject, gone, missed, mark, title } = useCard(p);
  return (
    <li className={`frow ${missed ? "is-miss" : ""} is-${lookOf(f)}`} {...fileMenuProps(() => subject)}>
      <button type="button" className="frow-open" onClick={open} title={title}>
        <FilePic key={`${file.mtime}${gone}`} f={file} scope={scope} gone={gone} />
        <span className="frow-body">
          <span className="frow-name clip">{f.name}</span>
          <span className="frow-sub">
            <span className="clip">{f.caption ?? `${kindWord(file)} · ${sizeText(file.size)}`}</span>
            {mark && <span className="fmark">{mark}</span>}
          </span>
        </span>
      </button>
      <MenuButton kind="file" subject={subject} label={f.name} />
    </li>
  );
}
