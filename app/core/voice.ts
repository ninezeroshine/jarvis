// Голосовой ввод: панель присылает запись микрофона, ядро распознаёт её в ElevenLabs Speech to Text и возвращает текст.
// Ключ берётся из хранилища внутри процесса и уходит только заголовком xi-api-key на api.elevenlabs.io: в ответах,
// текстах ошибок и журнале его нет. Запись живёт в памяти ядра до ответа сервиса и на диск не пишется.
import type { IncomingMessage, ServerResponse } from "node:http";
import { fail, failCode } from "./errors.ts";
import { Reply } from "./http.ts";
import type { Vault } from "./vault.ts";

const MB = 1024 * 1024;

/**
 * Параметры сверены 2026-11-22 с elevenlabs.io/docs/api-reference/speech-to-text/convert и /docs/overview/models.
 * scribe_v3 — самая точная пакетная модель, преемник scribe_v2. no_verbatim убирает слова-паразиты, фальстарты
 * и неречевые звуки; tag_audio_events=false убирает метки вроде (смех). Владелец говорит по-русски с английскими
 * терминами: основной язык задан явно (автоопределение на короткой фразе путает близкие языки), английский —
 * в secondary_language_codes, которые scribe_v3 держит для смешанной речи.
 */
export const VOICE = {
  url: "https://api.elevenlabs.io/v1/speech-to-text",
  model: "scribe_v3",
  language: "ru",
  secondary: ["en"],
  /** Десять минут записи панели — около 5 МБ; запас на браузер, который пишет плотнее. */
  maxBytes: 25 * MB,
  timeoutMs: 120e3,
} as const;

/** Что пишет MediaRecorder: Chrome и Edge — WebM, Firefox — Ogg, Safari — MP4. Заявленный тип сверяется с первыми байтами. */
const CONTAINERS = new Map<string, { ext: string; is: (b: Buffer) => boolean }>([
  ["audio/webm", { ext: "webm", is: (b) => b.length >= 4 && b.readUInt32BE(0) === 0x1a45dfa3 }],
  ["audio/ogg", { ext: "ogg", is: (b) => b.subarray(0, 4).toString("latin1") === "OggS" }],
  ["audio/mp4", { ext: "m4a", is: (b) => b.subarray(4, 8).toString("latin1") === "ftyp" }],
]);

export interface VoiceDeps {
  vault: Vault;
  /** Подмена для проверок: настоящий запрос в ElevenLabs из core/check.ts не уходит. */
  fetch?: typeof fetch;
}

/** Ключ ElevenLabs — по имени или сервису, а не по id: «ELEVENLABS», «Elevenlabs.io», «ELEVEN_LABS_API_KEY». */
const isElevenLabs = (k: { name: string; service: string }) => /elevenlabs/.test(`${k.name} ${k.service}`.toLowerCase().replace(/[^a-z]/g, ""));

type Key = { ok: true; name: string; value: string } | { ok: false; error: string };

function findKey(vault: Vault): Key {
  let k: ReturnType<Vault["secretFor"]>;
  try {
    k = vault.secretFor(isElevenLabs);
  } catch (e) {
    // хранилище закрыто или ещё открывается: причина в тексте, значений в нём нет
    return { ok: false, error: `Голосовой ввод ждёт хранилище ключей. ${(e as Error).message}` };
  }
  if (k.state === "ok") return { ok: true, name: k.name, value: k.value };
  if (k.state === "expired") return { ok: false, error: `Ключ ${k.name} истёк ${k.expiresAt}. Замени значение или срок на странице «Ключи» — и диктовка заработает.` };
  return { ok: false, error: "Для голосового ввода нужен ключ ElevenLabs. Добавь его на странице «Ключи»: в имени или сервисе должно быть слово ElevenLabs." };
}

/** Тело запроса в память, но не больше лимита (null — превышен). Лишнее дочитывается впустую, чтобы панель получила ответ. */
function readAudio(req: IncomingMessage, max: number): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        chunks.length = 0;
        return resolve(null);
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(size > max ? null : Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("close", () => reject(new Error("closed")));
  });
}

/**
 * Отказ ElevenLabs словами. Текст сервиса показываем только у ошибок самой записи (400, 422) и только после
 * вырезания значения ключа; у отказа по ключу (401, 403) текст сервиса не показываем вовсе.
 */
function upstreamError(status: number, body: unknown, keyName: string, clean: (s: string) => string): { error: string; keys?: true } {
  const detail = (body as { detail?: unknown } | null)?.detail;
  const first = (Array.isArray(detail) ? detail[0] : detail) as { status?: unknown; message?: unknown; msg?: unknown } | string | undefined;
  const code = typeof first === "object" && typeof first?.status === "string" ? first.status : "";
  const said = typeof first === "string" ? first : typeof first?.message === "string" ? first.message : typeof first?.msg === "string" ? first.msg : "";
  // Признак квоты проверяется раньше кода: её статус может прийти и с кодом 401 (на живом счёте не сверено)
  if (status === 402 || code === "quota_exceeded") return { error: "В ElevenLabs кончилась квота: пополни счёт или дождись обновления тарифа. Запись сохранена — повтори позже." };
  if (status === 401 || status === 403)
    return { error: `ElevenLabs не принял ключ ${keyName} (код ${status}). Проверь на странице «Ключи», что значение актуально, а в кабинете ElevenLabs — что у ключа есть право Speech to Text.`, keys: true };
  if (status === 429) return { error: "ElevenLabs просит подождать: слишком много запросов сразу. Запись сохранена — повтори через минуту." };
  if (status >= 400 && status < 500) return { error: `ElevenLabs не принял запись (код ${status}).${said ? ` Ответ сервиса: ${clean(said).slice(0, 240)}` : ""}` };
  return { error: `ElevenLabs сейчас не отвечает (код ${status}). Запись сохранена — нажми «Повторить».` };
}

/** Готов ли ключ: панель спрашивает до записи, чтобы не узнать об этом после двух минут речи. */
export function voiceReady(vault: Vault) {
  const k = findKey(vault);
  return k.ok ? { ready: true, maxBytes: VOICE.maxBytes } : { ready: false, error: k.error, keys: true };
}

/**
 * Распознать запись: тело запроса с типом audio/webm, audio/ogg или audio/mp4, до 25 МБ. Отказ, который чинится на странице
 * «Ключи», несёт keys — панель ведёт туда. Сбой — без текста исключения: в нём может оказаться что угодно.
 */
export async function transcribe(d: VoiceDeps, req: IncomingMessage, res: ServerResponse): Promise<{ text: string } | Reply | undefined> {
  try {
    return await recognize(d, req, res);
  } catch (e) {
    if (failCode(e)) throw e;
    console.error("[voice]", (e as Error).name);
    throw fail("Распознавание не удалось из-за сбоя в ядре. Запись сохранена — нажми «Повторить».", 500);
  }
}

async function recognize(d: VoiceDeps, req: IncomingMessage, res: ServerResponse): Promise<{ text: string } | Reply | undefined> {
  const type = String(req.headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  const container = CONTAINERS.get(type);
  if (!container) throw fail("Запись передаётся телом запроса с типом audio/webm, audio/ogg или audio/mp4", 415);
  const tooBig = () => fail(`Запись больше ${VOICE.maxBytes / MB} МБ. Диктуй частями покороче.`, 413);
  if (Number(req.headers["content-length"]) > VOICE.maxBytes) throw tooBig();

  const key = findKey(d.vault);
  if (!key.ok) return new Reply(409, { error: key.error, keys: true });

  const audio = await readAudio(req, VOICE.maxBytes);
  if (!audio) throw tooBig();
  if (!audio.length) throw fail("Запись пуста: микрофон не передал звук. Проверь его и продиктуй ещё раз.");
  if (!container.is(audio)) throw fail("Это не аудиозапись: содержимое не совпадает с заявленным типом", 415);

  const form = new FormData();
  form.set("model_id", VOICE.model);
  form.set("file", new Blob([new Uint8Array(audio)], { type }), `voice.${container.ext}`);
  form.set("language_code", VOICE.language);
  for (const code of VOICE.secondary) form.append("secondary_language_codes", code);
  form.set("tag_audio_events", "false");
  form.set("no_verbatim", "true");

  // Панель отменила запрос или закрылась — распознавание больше никому не нужно
  const gone = new AbortController();
  res.on("close", () => !res.writableEnded && gone.abort());
  const clean = (s: string) => s.split(key.value).join("[ключ]");
  let status: number;
  let body: unknown = null;
  try {
    const r = await (d.fetch ?? fetch)(VOICE.url, {
      method: "POST",
      headers: { "xi-api-key": key.value, accept: "application/json" },
      body: form,
      signal: AbortSignal.any([gone.signal, AbortSignal.timeout(VOICE.timeoutMs)]),
    });
    status = r.status;
    body = await r.json().catch(() => null);
  } catch (e) {
    if (gone.signal.aborted) return;
    // В журнал — только имя и код сбоя: в тексте исключения чужой библиотеки может оказаться что угодно
    const name = (e as Error).name;
    const cause = (e as { cause?: { code?: unknown } }).cause?.code;
    console.error("[voice] запрос в ElevenLabs:", name, typeof cause === "string" ? cause : "");
    if (name === "TimeoutError") throw fail(`ElevenLabs не ответил за ${VOICE.timeoutMs / 1000} секунд. Запись сохранена — нажми «Повторить».`, 504);
    throw fail("Нет связи с ElevenLabs: проверь интернет. Запись сохранена — нажми «Повторить».", 502);
  }
  if (status < 200 || status >= 300) {
    console.error("[voice] ElevenLabs ответил кодом", status);
    return new Reply(502, upstreamError(status, body, key.name, clean));
  }
  const text = (body as { text?: unknown } | null)?.text;
  if (typeof text !== "string") throw fail("ElevenLabs ответил без текста. Запись сохранена — нажми «Повторить».", 502);
  return { text: clean(text).trim() };
}
