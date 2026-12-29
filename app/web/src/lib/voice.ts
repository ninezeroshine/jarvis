// Голосовой ввод на стороне панели: запись микрофона (MediaRecorder), уровень по реальному сигналу (AnalyserNode)
// и отправка записи ядру. Распознаёт ядро — у панели ключа ElevenLabs нет. Запись живёт только в памяти страницы.
import { useEffect, useRef, useState } from "react";
import { atDesk } from "./phone.ts";

/** Предел одной записи. За полминуты до него таймер желтеет, на пределе запись сама уходит на распознавание. */
export const VOICE_MAX_SEC = 600;
export const VOICE_WARN_SEC = 30;
/** Короче — случайное нажатие: распознавать нечего. */
const MIN_MS = 500;
/** Отменённую запись длиннее этого можно вернуть: случайный Esc не должен стоить минуты речи. */
const KEEP_MS = 5000;
const MIME = ["audio/webm;codecs=opus", "audio/webm", "audio/ogg;codecs=opus", "audio/mp4"];
const own = { "x-jarvis": "1" };

export const voiceSupported = () =>
  typeof window !== "undefined" && typeof window.MediaRecorder === "function" && typeof navigator.mediaDevices?.getUserMedia === "function" && typeof window.AudioContext === "function";

export const clock = (sec: number) => `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

/**
 * idle — поле в обычном виде; asking — ждём ключ и разрешение браузера; recording — идёт запись;
 * transcribing — запись у ядра; failed — распознать не вышло, запись цела и её можно отправить ещё раз.
 */
export type VoicePhase = "idle" | "asking" | "recording" | "transcribing" | "failed";

export interface VoiceNote {
  tone: "faint" | "amber" | "coral";
  text: string;
  /** Показать ссылку на страницу «Ключи». */
  keys?: boolean;
  /** Отменённая запись ещё в памяти: её можно распознать. */
  restorable?: boolean;
}

export interface Dictation {
  supported: boolean;
  phase: VoicePhase;
  /** Секунды записи: идущей или последней. */
  seconds: number;
  /** Микрофон включён, но с начала записи молчит. */
  quiet: boolean;
  /** Разрешение браузера ждём дольше мгновения — пора подсказать, куда смотреть. */
  waiting: boolean;
  note: VoiceNote | null;
  /** Текущий уровень сигнала 0…1; вне записи — 0. */
  level: () => number;
  start(): void;
  /** Остановить запись и распознать. */
  finish(): void;
  /** Отменить то, что идёт сейчас: запрос разрешения, запись, распознавание, ожидание повтора. Длинная запись остаётся в памяти. */
  cancel(): void;
  /** Отправить сохранённую запись ещё раз (failed) или распознать отменённую. */
  retry(): void;
  dismiss(): void;
}

/** Диктовка идёт в одном поле: два микрофона сразу браузер не разведёт, а владелец не поймёт, куда попадёт текст. */
let holder: symbol | null = null;

function micProblem(e: unknown): string {
  const name = (e as { name?: string } | null)?.name ?? "";
  if (name === "NotAllowedError" || name === "SecurityError")
    return `Браузер не дал доступ к микрофону. Нажми на значок слева от адреса страницы, разреши микрофон и попробуй ещё раз. Если значка нет — ${atDesk("открой «Параметры Windows → Конфиденциальность → Микрофон»", "разреши микрофон браузеру в настройках телефона")}.`;
  if (name === "NotFoundError" || name === "OverconstrainedError") return `Микрофон не найден.${atDesk(" Подключи его или выбери устройство ввода в параметрах звука Windows.")}`;
  if (name === "NotReadableError" || name === "AbortError") return "Микрофон не отвечает: возможно, он занят другой программой. Закрой её и попробуй ещё раз.";
  return `Не удалось включить микрофон${name ? ` (${name})` : ""}. Попробуй ещё раз.`;
}

export function useDictation(onText: (text: string) => void): Dictation {
  const [phase, setPhaseState] = useState<VoicePhase>("idle");
  const [seconds, setSeconds] = useState(0);
  const [quiet, setQuiet] = useState(false);
  const [waiting, setWaiting] = useState(false);
  const [note, setNote] = useState<VoiceNote | null>(null);

  const me = useRef(Symbol("dictation"));
  const phaseRef = useRef<VoicePhase>("idle");
  /** Номер попытки: ответ, который пришёл после отмены, узнаёт, что он уже не нужен. */
  const attempt = useRef(0);
  const stream = useRef<MediaStream | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const audio = useRef<AudioContext | null>(null);
  const analyser = useRef<AnalyserNode | null>(null);
  const samples = useRef<Float32Array<ArrayBuffer> | null>(null);
  const startedAt = useRef(0);
  const peak = useRef(0);
  const tick = useRef<ReturnType<typeof setInterval> | null>(null);
  const askTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const held = useRef<Blob | null>(null);
  /** Длительность последней записи, мс: по ней отмена решает, хранить ли запись. */
  const length = useRef(0);
  /** Файл останавливаемой записи: отмена, пришедшая до его готовности, ждёт его же, а не теряет. */
  const stopped = useRef<Promise<Blob | null> | null>(null);
  const request = useRef<AbortController | null>(null);
  /** Предел размера записи называет ядро в ответе о готовности (VOICE.maxBytes в core/voice.ts): своей копии числа у панели нет. */
  const maxBytes = useRef(Infinity);
  /** Запись остановил предел, а не владелец: после вставки текста об этом надо сказать. */
  const cut = useRef(false);
  const onTextRef = useRef(onText);
  onTextRef.current = onText;

  const setPhase = (p: VoicePhase) => {
    phaseRef.current = p;
    setPhaseState(p);
    if (p === "idle" && holder === me.current) holder = null;
  };

  const level = () => {
    const a = analyser.current;
    const buf = samples.current;
    if (!a || !buf) return 0;
    a.getFloatTimeDomainData(buf);
    let sum = 0;
    for (const v of buf) sum += v * v;
    // −58 дБ — тишина комнаты, −12 дБ — громкая речь у микрофона
    const db = 20 * Math.log10(Math.sqrt(sum / buf.length) || 1e-7);
    const v = Math.max(0, Math.min(1, (db + 58) / 46));
    if (v > peak.current) peak.current = v;
    return v;
  };

  /** Отпустить микрофон: значок записи в браузере гаснет сразу. */
  const release = () => {
    if (tick.current) clearInterval(tick.current);
    if (askTimer.current) clearTimeout(askTimer.current);
    tick.current = askTimer.current = null;
    stream.current?.getTracks().forEach((t) => t.stop());
    void audio.current?.close().catch(() => undefined);
    stream.current = audio.current = analyser.current = samples.current = null;
    setWaiting(false);
    setQuiet(false);
  };

  /** Остановить запись и дождаться файла. Повторный вызов отдаёт тот же файл. */
  const stopRecorder = () =>
    (stopped.current ??= new Promise<Blob | null>((resolve) => {
      const rec = recorder.current;
      recorder.current = null;
      if (!rec || rec.state === "inactive") return resolve(null);
      const chunks: Blob[] = [];
      rec.ondataavailable = (e) => e.data.size > 0 && chunks.push(e.data);
      rec.onstop = () => resolve(chunks.length ? new Blob(chunks, { type: rec.mimeType || chunks[0]!.type }) : null);
      rec.onerror = () => resolve(null);
      rec.stop();
    }));

  const transcribe = async () => {
    const blob = held.current;
    if (!blob) return setPhase("idle");
    const my = ++attempt.current;
    holder = me.current;
    setNote(null);
    setPhase("transcribing");
    const fail = (text: string, keys?: boolean) => {
      setNote({ tone: "coral", text, keys });
      setPhase("failed");
    };
    if (blob.size > maxBytes.current) return fail("Запись получилась слишком большой для одного запроса. Продиктуй её частями покороче.");
    const ctl = new AbortController();
    request.current = ctl;
    let status = 0;
    type Answer = { text?: unknown; error?: unknown; keys?: unknown } | null;
    let body: Answer = null;
    try {
      const r = await fetch("/api/voice/transcribe", { method: "POST", headers: { ...own, "content-type": blob.type || "audio/webm" }, body: blob, signal: ctl.signal });
      status = r.status;
      body = (await r.json().catch(() => null)) as Answer;
    } catch {
      if (my !== attempt.current) return;
      return fail("Ядро не ответило — запись цела. Проверь, что Jarvis запущен, и нажми «Повторить».");
    }
    if (my !== attempt.current) return;
    if (status !== 200 || typeof body?.text !== "string")
      return fail(typeof body?.error === "string" ? body.error : `Ядро ответило ошибкой ${status} — запись цела, нажми «Повторить».`, body?.keys === true);
    held.current = null;
    const text = body.text.trim();
    if (!text) {
      setNote({ tone: "amber", text: "Слов в записи не слышно — только тишина или шум. Проверь микрофон и продиктуй ещё раз." });
      return setPhase("idle");
    }
    if (cut.current) setNote({ tone: "amber", text: `Запись остановилась на пределе в ${VOICE_MAX_SEC / 60} минут — текст вставлен. Продолжение продиктуй новой записью.` });
    cut.current = false;
    setPhase("idle");
    onTextRef.current(text);
  };

  const finish = async () => {
    if (phaseRef.current !== "recording") return;
    const ms = (length.current = performance.now() - startedAt.current);
    phaseRef.current = "transcribing"; // второй вызов до конца остановки ничего не сделает
    const my = attempt.current;
    const blob = await stopRecorder();
    release();
    if (my !== attempt.current) return; // пока запись останавливалась, её отменили: файл забрала отмена
    if (!blob || ms < MIN_MS) {
      setNote({ tone: "amber", text: "Запись слишком короткая. Нажми микрофон, скажи фразу и нажми «Готово»." });
      return setPhase("idle");
    }
    held.current = blob;
    void transcribe();
  };

  const start = async () => {
    if (phaseRef.current !== "idle" || !voiceSupported()) return;
    if (holder && holder !== me.current) return setNote({ tone: "amber", text: "Диктовка уже идёт в другом поле — закончи её там." });
    holder = me.current;
    const my = ++attempt.current;
    held.current = stopped.current = null;
    length.current = 0;
    cut.current = false;
    setNote(null);
    setSeconds(0);
    setPhase("asking");
    const stop = (n: VoiceNote) => {
      release();
      setNote(n);
      setPhase("idle");
    };
    // Сначала ключ: узнать, что его нет, лучше до записи, а не после двух минут речи
    try {
      const r = await fetch("/api/voice", { headers: own });
      const j = (await r.json().catch(() => null)) as { ready?: boolean; maxBytes?: unknown; error?: string; keys?: boolean } | null;
      if (my !== attempt.current) return;
      if (!r.ok || !j?.ready) return stop({ tone: "coral", text: j?.error ?? `Ядро ответило ошибкой ${r.status}: голосовой ввод недоступен.`, keys: j?.keys === true });
      if (typeof j.maxBytes === "number") maxBytes.current = j.maxBytes;
    } catch {
      if (my !== attempt.current) return;
      return stop({ tone: "coral", text: "Ядро не ответило: голосовой ввод недоступен. Проверь, что Jarvis запущен." });
    }
    askTimer.current = setTimeout(() => setWaiting(true), 700);
    let media: MediaStream;
    try {
      media = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    } catch (e) {
      if (my !== attempt.current) return;
      return stop({ tone: "coral", text: micProblem(e) });
    }
    if (my !== attempt.current) return media.getTracks().forEach((t) => t.stop());
    stream.current = media;
    try {
      const ctx = new AudioContext();
      audio.current = ctx;
      void ctx.resume().catch(() => undefined);
      const node = ctx.createAnalyser();
      node.fftSize = 1024;
      ctx.createMediaStreamSource(media).connect(node);
      analyser.current = node;
      samples.current = new Float32Array(node.fftSize);
      const mimeType = MIME.find((m) => MediaRecorder.isTypeSupported(m));
      // 64 кбит/с моно Opus — речь без потерь для распознавания, десять минут весят около 5 МБ
      const rec = new MediaRecorder(media, { ...(mimeType ? { mimeType } : {}), audioBitsPerSecond: 64000 });
      recorder.current = rec;
      rec.start();
    } catch {
      return stop({ tone: "coral", text: "Браузер не смог начать запись с этого микрофона. Попробуй ещё раз или выбери другое устройство ввода." });
    }
    // Микрофон выдернули или отобрали — распознаём то, что успели записать
    media.getAudioTracks()[0]?.addEventListener("ended", () => void finish());
    if (askTimer.current) clearTimeout(askTimer.current);
    setWaiting(false);
    startedAt.current = performance.now();
    peak.current = 0;
    setPhase("recording");
    tick.current = setInterval(() => {
      const sec = (performance.now() - startedAt.current) / 1000;
      setSeconds(Math.floor(sec));
      level();
      setQuiet(sec > 3 && peak.current < 0.06);
      if (sec >= VOICE_MAX_SEC) {
        cut.current = true;
        void finish();
      }
    }, 250);
  };

  // Правило одно для любой фазы: длинную запись отмена не стирает, её можно распознать из заметки под полем
  const cancel = async () => {
    const p = phaseRef.current;
    if (p === "idle") return;
    attempt.current++;
    request.current?.abort();
    if (p === "recording") length.current = performance.now() - startedAt.current;
    phaseRef.current = "idle";
    const blob = p === "asking" ? null : (held.current ?? (await stopRecorder()));
    release();
    held.current = blob && length.current >= KEEP_MS ? blob : null;
    setNote(held.current ? { tone: "faint", text: `Запись ${clock(length.current / 1000)} отменена.`, restorable: true } : null);
    setPhase("idle");
  };

  const retry = () => {
    if (!held.current || (holder && holder !== me.current)) return;
    if (phaseRef.current === "failed" || phaseRef.current === "idle") void transcribe();
  };

  const dismiss = () => {
    if (phaseRef.current === "idle") held.current = null;
    setNote(null);
  };

  // Поле убрали с экрана посреди диктовки: микрофон отпускается, запрос отменяется
  useEffect(
    () => () => {
      attempt.current++;
      request.current?.abort();
      const rec = recorder.current;
      recorder.current = null;
      if (rec && rec.state !== "inactive") rec.stop();
      release();
      if (holder === me.current) holder = null;
    },
    [], // eslint-disable-line react-hooks/exhaustive-deps
  );

  return { supported: voiceSupported(), phase, seconds, quiet, waiting, note, level, start: () => void start(), finish: () => void finish(), cancel: () => void cancel(), retry, dismiss };
}
