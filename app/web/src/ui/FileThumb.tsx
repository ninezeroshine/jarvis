// Миниатюра файла: уменьшенную картинку и первую страницу PDF рисует ядро, кадр видео — сам браузер, у остального — значок.
// FilePic — только картинка: из неё собраны карточки приложенных файлов (ui/feed/Files.tsx) и плитка под текстом (FileThumb).
import { Archive, Box, File, FileCode, FileText, Film, Globe, Image as ImageIcon, Music, Play, Table, type LucideIcon } from "lucide-react";
import { useState, type SyntheticEvent } from "react";
import { lookOf, type FileLook } from "../lib/filetext.ts";
import { diskPicture, diskRaw, type DiskFile } from "../lib/files.ts";
import { fileMenuProps } from "./ContextMenu.tsx";

const ICON: Record<FileLook, LucideIcon> = { image: ImageIcon, video: Film, audio: Music, pdf: FileText, page: Globe, model: Box, doc: FileText, sheet: Table, archive: Archive, code: FileCode, other: File };

type Pictured = Pick<DiskFile, "path" | "name" | "kind" | "mtime">;

/** gone — файла уже нет: миниатюра ещё может лежать у ядра. Файл сменился — рисуй с новым key. onRatio — пропорции снимка, когда он загрузился. */
export function FilePic({ f, scope, gone, onRatio }: { f: Pictured; scope: string; gone?: boolean; onRatio?: (ratio: number) => void }) {
  // Не вышла лёгкая копия — пробуем саму картинку: незнакомый ядру вариант браузер может знать
  const [src, setSrc] = useState<"light" | "full" | "none">("light");
  const [ready, setReady] = useState(false);
  const Icon = ICON[lookOf(f)];
  const drawn = f.kind === "image" || f.kind === "pdf" || (f.kind === "svg" && !gone);
  const shown = (e: SyntheticEvent<HTMLImageElement | HTMLVideoElement>) => {
    const el = e.currentTarget, [w, h] = el instanceof HTMLVideoElement ? [el.videoWidth, el.videoHeight] : [el.naturalWidth, el.naturalHeight];
    if (w && h) onRatio?.(w / h);
    setReady(true);
  };
  const wait = ready ? "" : "skel";
  if (src === "none" || (!drawn && (f.kind !== "video" || gone)))
    return (
      <span className="file-pic is-icon">
        <Icon size={20} strokeWidth={1.7} />
      </span>
    );
  if (f.kind === "video")
    return (
      <span className={`file-pic ${wait}`}>
        <video src={`${diskRaw(f.path, scope)}&v=${f.mtime}#t=0.5`} preload="metadata" muted playsInline tabIndex={-1} onLoadedData={shown} onLoadedMetadata={shown} onError={() => setSrc("none")} />
        <Play size={16} className="file-play" />
      </span>
    );
  return (
    <span className={`file-pic ${wait}`}>
      <img
        className={f.kind === "svg" ? "is-whole" : undefined}
        src={src === "light" ? diskPicture(f, scope) : `${diskRaw(f.path, scope)}&v=${f.mtime}`}
        alt=""
        loading="lazy"
        decoding="async"
        onLoad={shown}
        onError={() => setSrc(src === "light" && f.kind === "image" && !gone ? "full" : "none")}
      />
    </span>
  );
}

export function FileThumb({ f, scope, onOpen }: { f: DiskFile; scope: string; onOpen: () => void }) {
  return (
    <li {...fileMenuProps(() => ({ ...f, scope, open: onOpen }))}>
      <button type="button" className="fthumb" onClick={onOpen} aria-label={`Открыть ${f.name}`} title={f.path}>
        <FilePic f={f} scope={scope} />
        <span className="fthumb-name clip">{f.name}</span>
      </button>
    </li>
  );
}
