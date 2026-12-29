// Чип вложения: один и тот же в лотке поля ввода (прогресс, ошибка, крестик) и в ленте (клик открывает).
import { AlertTriangle, FileArchive, FileText, Image as ImageIcon, Loader2, RotateCw, Undo2, X } from "lucide-react";
import { useState } from "react";
import type { AttachmentKind } from "../lib/types.ts";

const ICON: Record<AttachmentKind, typeof FileText> = { image: ImageIcon, pdf: FileText, text: FileText, file: FileArchive };

export interface ChipProps {
  name: string;
  kind: AttachmentKind;
  /** Размер и подробности под именем: «412 КБ · 1920×1080». */
  sub: string;
  state?: "prep" | "up" | "ready" | "error";
  pct?: number;
  /** Причина отказа словами; показывается вместо подробностей. */
  error?: string;
  /** Адрес миниатюры: картинка или первая страница PDF. */
  thumb?: string;
  /** Адрес видео: миниатюра — его кадр. */
  clip?: string;
  /** Янтарное предупреждение: ключ заменён, большой PDF. */
  warn?: string;
  /** Файл удалён по сроку: чип тусклый и не открывается. */
  dim?: boolean;
  onOpen?: () => void;
  onRemove?: () => void;
  onRetry?: () => void;
  /** Вставленный текст: вернуть его в поле ввода. */
  onRestore?: () => void;
}

export function AttachmentChip({ name, kind, sub, state = "ready", pct = 0, error, thumb, clip, warn, dim, onOpen, onRemove, onRetry, onRestore }: ChipProps) {
  const Icon = ICON[kind];
  // Миниатюра не нарисовалась (PDF под паролем, незнакомый кодек) — остаётся значок
  const [bare, setBare] = useState(false);
  const busy = state === "prep" || state === "up";
  const body = (
    <>
      {thumb && state === "ready" && !bare ? (
        <img className="att-thumb" src={thumb} alt="" loading="lazy" onError={() => setBare(true)} />
      ) : clip && state === "ready" && !bare ? (
        <video className="att-thumb" src={clip} preload="metadata" muted playsInline tabIndex={-1} onError={() => setBare(true)} />
      ) : (
        <span className="att-icon">{busy ? <Loader2 size={15} className="spin" /> : state === "error" ? <AlertTriangle size={15} /> : <Icon size={15} />}</span>
      )}
      <span className="att-body">
        <span className="att-name clip">{name}</span>
        {state === "error" ? (
          <span className="att-sub att-err" role="alert">
            {error}
          </span>
        ) : (
          <span className={`att-sub ${warn ? "att-warn" : ""}`}>{state === "prep" ? "готовлю…" : state === "up" ? `загружаю ${pct}%` : warn ? `${sub} · ${warn}` : sub}</span>
        )}
      </span>
    </>
  );
  return (
    <li className={`att is-${state} ${dim ? "is-dim" : ""}`} data-tip={warn && state === "ready" ? warn : undefined}>
      {onOpen && !dim ? (
        <button type="button" className="att-main" onClick={onOpen} aria-label={`Открыть ${name}`}>
          {body}
        </button>
      ) : (
        <span className="att-main">{body}</span>
      )}
      {busy && (
        <span className="att-bar" role="progressbar" aria-label={`Загрузка ${name}`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={state === "up" ? pct : 0}>
          <i style={{ transform: `scaleX(${state === "up" ? pct / 100 : 0.04})` }} />
        </span>
      )}
      {onRetry && (
        <button type="button" className="att-act" onClick={onRetry} aria-label={`Повторить загрузку ${name}`}>
          <RotateCw size={12} /> Повторить
        </button>
      )}
      {onRestore && state === "ready" && (
        <button type="button" className="att-act" onClick={onRestore} aria-label="Вернуть вставленный текст в поле ввода" data-tip="Вернуть текст в поле ввода">
          <Undo2 size={12} /> в поле
        </button>
      )}
      {onRemove && (
        <button type="button" className="att-x" onClick={onRemove} aria-label={`Убрать ${name}`}>
          <X size={13} />
        </button>
      )}
    </li>
  );
}
