// Диктовка в поле ввода: кнопка микрофона и панель записи — «отмена · дорожка уровня · время · готово».
// Дорожка рисуется по реальному сигналу микрофона: правый край — «сейчас», штрихи уходят влево, как на дорожках пульса.
// Цвет держит смысл: янтарь — говорит человек, лайм — запись читает модель, коралл — не получилось.
import { Check, Loader2, Mic, RotateCw, X } from "lucide-react";
import { motion, useReducedMotion, type Variants } from "motion/react";
import { useEffect, useRef, type Ref } from "react";
import { VOICE_MAX_SEC, VOICE_WARN_SEC, clock, type Dictation } from "../lib/voice.ts";
import { SwapText, ease } from "./primitives.tsx";

/** Клавиша диктовки. По физической клавише: на русской раскладке это та же «M». */
export const VOICE_KEY = "Alt+M";
export const isVoiceKey = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; code: string }) => e.altKey && !e.ctrlKey && !e.metaKey && e.code === "KeyM";

export function MicButton({ voice, onStart }: { voice: Dictation; onStart: () => void }) {
  const asking = voice.phase === "asking";
  return (
    <button
      type="button"
      className="composer-clip voice-mic"
      onClick={asking ? voice.cancel : onStart}
      aria-label={asking ? "Отменить включение микрофона" : "Диктовать голосом"}
      aria-keyshortcuts={VOICE_KEY}
      aria-busy={asking}
      data-tip-end
      data-tip={asking ? "Включаю микрофон…" : `Диктовать · ${VOICE_KEY}`}
    >
      {asking ? <Loader2 size={16} className="spin" /> : <Mic size={16} />}
    </button>
  );
}

// ---------- дорожка уровня ----------

type WaveMode = "live" | "scan" | "still";
interface Sample {
  t: number;
  v: number;
  /** Точка до начала речи: пустая дорожка, по которой видно, куда поедут штрихи. */
  ghost: boolean;
}
const BAR = 2;
const STEP = 4;
/** Один штрих — 70 мс звука: дорожка идёт со скоростью 57 px в секунду. */
const SLICE = 70;
const KEEP = 600;

/** Тишина комнаты не должна рисовать штрихи: порог срезает шум, степень раздвигает тихую и громкую речь. */
const height = (v: number) => Math.max(0, (v - 0.14) / 0.86) ** 1.5;

function Waveform({ level, mode }: { level: () => number; mode: WaveMode }) {
  const reduced = useReducedMotion();
  const canvas = useRef<HTMLCanvasElement>(null);
  const dot = useRef<HTMLSpanElement>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const levelRef = useRef(level);
  levelRef.current = level;
  /** Запустить остановленный цикл отрисовки: сменился режим или размер дорожки. */
  const wake = useRef<(() => void) | null>(null);

  // Без анимаций дорожка не едет: уровень показывает прозрачность одной точки. Вне записи точка стоит, таймер не идёт.
  const live = mode === "live";
  useEffect(() => {
    if (!reduced) return;
    const show = (v: number) => {
      if (dot.current) dot.current.style.opacity = String(0.25 + 0.75 * v);
    };
    if (!live) return show(0);
    const id = setInterval(() => show(height(levelRef.current())), 120);
    return () => clearInterval(id);
  }, [reduced, live]);

  useEffect(() => {
    if (reduced) return;
    const el = canvas.current;
    const ctx = el?.getContext("2d");
    if (!el || !ctx) return;
    const css = getComputedStyle(el);
    const color = (name: string) => css.getPropertyValue(name).trim();
    const paint = { voice: color("--amber"), ghost: color("--fg-4"), dim: color("--fg-3"), model: color("--lime") };

    let w = 0;
    let h = 0;
    const fit = () => {
      const dpr = window.devicePixelRatio || 1;
      w = el.clientWidth;
      h = el.clientHeight;
      el.width = Math.round(w * dpr);
      el.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const born = performance.now();
    const samples: Sample[] = [];
    for (let i = KEEP; i >= 1; i--) samples.push({ t: born - i * SLICE, v: 0, ghost: true });
    let frozen: number | null = null;
    /** 1 — штрихи янтарные (идёт запись), 0 — погасли (запись остановлена). Гаснут плавно. */
    let warm = 1;
    let prev = born;
    let raf = 0;

    const frame = (now: number) => {
      const m = modeRef.current;
      const dt = Math.min(64, now - prev);
      prev = now;
      if (m === "live") {
        frozen = null;
        let cur = samples[samples.length - 1]!;
        if (cur.ghost || now - cur.t >= SLICE) {
          // вкладка была в фоне и кадров не было — дорожка продолжается с «сейчас», а не догоняет пропуск
          cur = { t: now - cur.t > SLICE * 4 ? now : cur.t + SLICE, v: 0, ghost: false };
          samples.push(cur);
          if (samples.length > KEEP) samples.shift();
        }
        cur.v = Math.max(cur.v, levelRef.current());
      } else frozen ??= now;
      warm += ((m === "live" ? 1 : 0) - warm) * Math.min(1, dt / 90);
      if (m !== "live" && warm < 0.01) warm = 0;

      const at = frozen ?? now;
      const mid = h / 2;
      const top = h - 10;
      // распознавание: по застывшей записи слева направо идёт лаймовый блик — модель её читает
      let sweep = -1e6;
      if (m === "scan" && frozen !== null) {
        const p = ((now - frozen) % 1500) / 1500;
        sweep = -48 + (p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2) * (w + 96);
      }
      ctx.clearRect(0, 0, w, h);
      for (let i = samples.length - 1; i >= 0; i--) {
        const s = samples[i]!;
        const x = w - ((at - s.t) / SLICE) * STEP - BAR;
        if (x < -BAR) break;
        const bar = s.ghost ? BAR : Math.max(BAR, height(s.v) * top);
        const draw = (fill: string, alpha: number) => {
          if (alpha <= 0.01) return;
          ctx.globalAlpha = alpha;
          ctx.fillStyle = fill;
          ctx.beginPath();
          ctx.roundRect(x, mid - bar / 2, BAR, bar, 1);
          ctx.fill();
        };
        if (s.ghost) draw(paint.ghost, 1);
        else {
          draw(paint.dim, 1 - warm);
          draw(paint.voice, warm);
        }
        draw(paint.model, Math.max(0, 1 - Math.abs(x - sweep) / 44));
      }
      ctx.globalAlpha = 1;
      // Запись стоит (распознать не вышло или панель закрывается) и штрихи погасли: рисовать больше нечего,
      // цикл ждёт смены режима или размера
      raf = m === "still" && warm === 0 ? 0 : requestAnimationFrame(frame);
    };
    const run = () => {
      raf ||= requestAnimationFrame(frame);
    };
    wake.current = run;
    // смена размера стирает canvas: остановленную дорожку надо нарисовать заново
    const sizes = new ResizeObserver(() => {
      fit();
      run();
    });
    sizes.observe(el);
    fit();
    run();
    return () => {
      wake.current = null;
      cancelAnimationFrame(raf);
      sizes.disconnect();
    };
  }, [reduced]);

  useEffect(() => {
    wake.current?.();
  }, [mode]);

  if (reduced)
    return (
      <span className="voice-wave voice-still" aria-hidden>
        <span ref={dot} className="voice-dot" data-mode={mode} />
      </span>
    );
  return <canvas ref={canvas} className="voice-wave" aria-hidden />;
}

// ---------- панель записи ----------

/** custom — «высокая» панель: над ней остался набранный текст, поэтому она раскрывается и сворачивается по высоте. */
/** Без анимаций остаётся только прозрачность. */
const calmMotion: Variants = { hidden: { opacity: 0 }, shown: { opacity: 1 } };
const barMotion: Variants = {
  hidden: (tall: boolean) => (tall ? { opacity: 0, height: 0, marginTop: -6, filter: "blur(6px)" } : { opacity: 0, filter: "blur(6px)" }),
  shown: (tall: boolean) => (tall ? { opacity: 1, height: 38, marginTop: 0, filter: "blur(0px)" } : { opacity: 1, filter: "blur(0px)" }),
};

export function VoiceBar({ ref, voice, tall }: { ref?: Ref<HTMLDivElement>; voice: Dictation; tall: boolean }) {
  const main = useRef<HTMLButtonElement>(null);
  const reduced = useReducedMotion();
  const { phase, seconds } = voice;
  const recording = phase === "recording";
  const failed = phase === "failed";
  const near = recording && VOICE_MAX_SEC - seconds <= VOICE_WARN_SEC;

  // Фокус — на главной кнопке панели: Enter и пробел заканчивают запись, а поле под ней занято
  useEffect(() => {
    main.current?.focus({ preventScroll: true });
  }, []);

  return (
    <motion.div
      ref={ref}
      className="voice-bar"
      data-phase={phase}
      role="group"
      aria-label="Диктовка"
      custom={tall}
      variants={reduced ? calmMotion : barMotion}
      initial="hidden"
      animate="shown"
      exit="hidden"
      transition={{ duration: 0.22, ease }}
    >
      <button
        type="button"
        className="composer-clip"
        onClick={voice.cancel}
        aria-label={failed ? "Закрыть диктовку" : recording ? "Отменить запись" : "Отменить распознавание"}
        data-tip={failed ? "Закрыть · Esc" : "Отмена · Esc"}
      >
        <X size={16} />
      </button>
      <Waveform level={voice.level} mode={recording ? "live" : phase === "transcribing" ? "scan" : "still"} />
      {recording ? (
        <span className={`voice-state num ${near ? "amber" : "muted"}`} role="timer" aria-label={`Идёт запись, ${clock(seconds)}`}>
          {clock(seconds)}
        </span>
      ) : (
        <SwapText className={`voice-state ${failed ? "coral" : "muted"}`} text={failed ? "Не распознано" : "Распознаю…"} />
      )}
      <button
        ref={main}
        type="button"
        className={`composer-btn ${recording ? "" : "is-stop"}`}
        onClick={recording ? voice.finish : failed ? voice.retry : undefined}
        aria-disabled={phase === "transcribing"}
        aria-label={recording ? "Готово: распознать запись" : failed ? "Повторить распознавание" : "Идёт распознавание"}
        data-tip-end
        data-tip={recording ? `Готово · ${VOICE_KEY}` : failed ? "Повторить" : undefined}
      >
        {recording ? <Check size={16} /> : failed ? <RotateCw size={16} /> : <Loader2 size={16} className="spin" />}
      </button>
    </motion.div>
  );
}
