// Картинка: сначала лёгкая копия, поверх — оригинал. Щипок и двойное касание, Ctrl + колесо, «+», «−», «0»; крупная
// двигается пальцем, мышью и стрелками.
import { Minus, Plus } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import type { Shown } from "../../lib/files.ts";
import { touch } from "../../lib/phone.ts";
import { useZoom } from "./gestures.ts";
import { grow } from "./grow.ts";
import { Miss, Wait, useLoad } from "./parts.tsx";
import type { ViewProps } from "./registry.tsx";

/** Выше этого отношения высоты к ширине картинка, вписанная целиком, становится нечитаемой полоской: такая идёт по ширине. */
const TALL = 2.2;
/** Сторона лёгкой копии: копия меньше этого — и сама картинка такая. */
const LIGHT = 640;

interface PictureProps {
  src: string;
  preview?: string;
  name: string;
  /** Размер известен до загрузки: место под картинкой верное сразу. */
  dims?: Shown["dims"];
  /** false — сосед в галерее: пока до него не долистали, хватает лёгкой копии. */
  active?: boolean;
  onBad: () => void;
  onZoom?: (zoomed: boolean) => void;
}
export function Picture({ src, preview, name, dims, active = true, onBad, onZoom }: PictureProps) {
  const [size, setSize] = useState<{ w: number; h: number; guess?: boolean } | null>(dims ? { w: dims[0], h: dims[1] } : null);
  const [ready, setReady] = useState(false);
  /** На экране уже есть что показать: копия или сам оригинал. */
  const [drawn, setDrawn] = useState(false);
  const wanted = useRef(false);
  wanted.current ||= active || !preview;
  const full = useRef<HTMLImageElement>(null);
  const z = useZoom({
    active,
    // Настоящий размер ещё неизвестен: копия растягивается по окну, оригинал почти всегда не меньше
    fit: (room) => (size ? Math.min(size.guess ? Infinity : 1, room.w / size.w, size.h / size.w > TALL ? (size.guess ? Infinity : 1) : room.h / size.h) : 1),
    near: (fit) => (touch() ? Math.max(fit * 2.5, 1) : fit < 1 ? 1 : 2),
    min: 0.05, max: 16,
  });
  const known = (el: HTMLImageElement) => setSize({ w: el.naturalWidth || 800, h: el.naturalHeight || 600 });
  // Размер оригинала известен по первым его байтам: место под картинкой верное, пока она ещё едет. У соседа оригинала нет —
  // и ждать нечего; приехал или не открылся — тоже
  const original = wanted.current;
  useEffect(() => {
    if (!original) return;
    let raf = 0;
    const look = () => {
      const el = full.current;
      if (el?.naturalWidth) known(el);
      else if (el && !el.complete) raf = requestAnimationFrame(look);
    };
    look();
    return () => cancelAnimationFrame(raf);
  }, [src, original]);
  useEffect(() => {
    if (active) onZoom?.(z.zoomed);
  }, [active, z.zoomed, onZoom]);
  const seat = active && drawn && !!size && z.room.w > 0;
  useLayoutEffect(() => {
    if (seat) grow(z.box!.querySelector<HTMLElement>("[data-zoom]")!, z.box!);
  }, [seat]); // eslint-disable-line react-hooks/exhaustive-deps

  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    const el = z.box!;
    // Палец крупную картинку прокручивает сам браузер
    if (e.button || e.pointerType === "touch" || (el.scrollWidth <= el.clientWidth && el.scrollHeight <= el.clientHeight)) return;
    drag.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop };
    el.setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (d) z.box!.scrollTo(d.left - (e.clientX - d.x), d.top - (e.clientY - d.y));
  };
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === "+" || e.key === "=") z.zoomTo(z.scale * 1.25);
    else if (e.key === "-") z.zoomTo(z.scale / 1.25);
    else if (e.key === "0") z.zoomTo(null);
    else if (e.key === "1") z.zoomTo(1);
    else return;
    e.preventDefault();
  };
  return (
    <div className="fv-pic" onKeyDown={onKeyDown}>
      <div
        className="fv-pic-box"
        ref={z.setBox}
        tabIndex={0}
        role="group"
        aria-label="Картинка: плюс и минус меняют масштаб, ноль вписывает в окно"
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={() => (drag.current = null)}
        onPointerCancel={() => (drag.current = null)}
        onDoubleClick={(e) => {
          const r = z.box!.getBoundingClientRect();
          z.toggle(e.clientX - r.left, e.clientY - r.top);
        }}
      >
        <div data-zoom className="fv-pic-in" style={size && z.room.w ? { width: size.w * z.scale, height: size.h * z.scale } : undefined}>
          {preview && !ready && (
            <img
              src={preview}
              alt=""
              draggable={false}
              className="is-ready"
              onLoad={(e) => {
                const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
                // Ядро знает размер до поворота, записанного камерой: копия лежит иначе — стороны меняются местами
                setSize((s) => (!s ? { w, h, guess: Math.max(w, h) >= LIGHT } : w !== h && w > h !== s.w > s.h ? { w: s.h, h: s.w } : s));
                setDrawn(true);
              }}
            />
          )}
          {original && (
            <img
              ref={full}
              src={src}
              alt={name}
              draggable={false}
              className={ready ? "is-ready" : ""}
              // Проявление поверх копии мигнуло бы: она уходит в тот же миг
              style={preview ? { transition: "none" } : undefined}
              // У SVG без размеров натуральная сторона бывает нулевой
              onLoad={(e) => (known(e.currentTarget), setReady(true), setDrawn(true))}
              onError={onBad}
            />
          )}
        </div>
      </div>
      {/* Пальцем масштаб меняют щипком и двойным касанием */}
      {active && size && !size.guess && !touch() && (
        <div className="fv-zoom is-pic">
          <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => z.zoomTo(z.scale / 1.25)} aria-label="Мельче">
            <Minus />
          </button>
          <button type="button" className="btn btn-ghost btn-sm num" onClick={() => z.zoomTo(z.zoomed ? null : 1)} title={`${size.w}×${size.h}`} aria-label={z.zoomed ? "Вписать в окно" : "Показать в настоящем размере"}>
            {Math.round(z.scale * 100)}%
          </button>
          <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => z.zoomTo(z.scale * 1.25)} aria-label="Крупнее">
            <Plus />
          </button>
        </div>
      )}
    </div>
  );
}

export const BROKEN = "Браузер этот файл не открыл: он повреждён, или такой формат и кодек браузеру не знакомы.";
export const PictureView = ({ f, bad, active, onZoom }: ViewProps) => <Picture src={f.url} preview={f.preview} name={f.name} dims={f.dims} active={active} onBad={() => bad(BROKEN)} onZoom={onZoom} />;

/** SVG рисуется картинкой: в ней скрипты не работают. У вложения адреса картинки нет, поэтому data:, а не blob: — он унаследовал бы адрес панели. */
export function SvgView({ f, source, bad, active, onZoom }: ViewProps) {
  const { data, error, retry } = useLoad(async () => (source.from === "disk" ? f.url : `data:image/svg+xml;charset=utf-8,${encodeURIComponent((await f.text()).text)}`), [f.url]);
  if (error) return <Miss error={error} retry={retry} />;
  return data ? <Picture src={data} name={f.name} active={active} onBad={() => bad(BROKEN)} onZoom={onZoom} /> : <Wait />;
}
