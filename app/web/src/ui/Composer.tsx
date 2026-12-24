// Единое поле ввода панели: текст с автовысотой, лоток вложений, скрепка, вставка из буфера, перетаскивание,
// кнопка отправки или остановки и черновик. Стоит на главном экране, в боковой панели, на странице запуска
// и в окне новой сессии. Возврат текста и вложений при отказе ядра — здесь, а не в каждом экране.
// Диктовка подключена хуком useDictationField.ts, подпись под полем — ComposerHint.tsx.
import { ArrowUp, CircleStop, Paperclip } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from "react";
import type { AttachmentMeta } from "../lib/types.ts";
import { LIMITS, discard, kindText, prepare, rawUrl, sizeText, takeParcel, unsentMeta, upload, useFileDrag, useInbox } from "../lib/attachments.ts";
import { announce, useStore } from "../lib/store.ts";
import { appendQuote } from "../lib/insert.ts";
import { AttachmentChip } from "./AttachmentChip.tsx";
import { ComposerHint } from "./ComposerHint.tsx";
import { MicButton, VoiceBar } from "./Dictation.tsx";
import { ActionView } from "./ActionView.tsx";
import { useDictationField } from "./useDictationField.ts";

export interface ComposerMessage {
  text: string;
  attachments: string[];
}

export interface ComposerHandle {
  focus(): void;
  /** Подставить текст в поле (подсказка, быстрый шаг, «вернуть в поле») и поставить туда курсор. */
  setText(text: string): void;
  /** Дописать в конец, не затирая набранное (цитата из меню), и поставить курсор после неё. */
  append(text: string): void;
  addFiles(files: File[]): void;
  submit(): void;
}

export interface ComposerState {
  /** Поле и лоток пусты. */
  empty: boolean;
  /** Набранный текст без пробелов по краям. */
  text: string;
  /** Отправить можно: есть что слать, загрузки закончились, ошибок в лотке нет. */
  ready: boolean;
}

interface Item {
  key: string;
  name: string;
  size: number;
  state: "prep" | "up" | "ready" | "error";
  pct: number;
  error?: string;
  meta?: AttachmentMeta;
  /** Исходный файл — для «Повторить». */
  file?: File;
  /** Вложение из черновика: id, по которому ядро спрашивают, цело ли оно ещё. */
  draftId?: string;
  /** Текст длинной вставки — для «вернуть в поле». */
  pasted?: string;
}

interface Props {
  ref?: Ref<ComposerHandle>;
  /** Ключ черновика в localStorage и адрес для passTo. Без ключа черновик не хранится. */
  draftKey?: string;
  placeholder: string;
  /** true — сообщение принято. false — текст и вложения возвращаются в поле. */
  onSubmit: (m: ComposerMessage) => Promise<boolean>;
  /** Идёт ход: вместо отправки показывается «Прервать», отправка с клавиатуры остаётся. */
  working?: boolean;
  onStop?: () => void;
  /** Можно ли прикладывать файлы. */
  attachments?: boolean;
  /** Показывать ли микрофон: диктовка вставляет распознанный текст в позицию курсора. */
  voice?: boolean;
  submitOn?: "enter" | "ctrl-enter";
  /** Когда очищать поле: сразу по нажатию (чат) или только после успеха (форма запуска). */
  clearOn?: "send" | "success";
  /** Без своей кнопки отправки: её роль играет кнопка формы, которая зовёт submit(). */
  hideSend?: boolean;
  /** Кнопка «Отправить» доступна и с пустым полем не бывает; это — дополнительное условие экрана. */
  canSubmit?: boolean;
  rows?: number;
  maxHeight?: number;
  className?: string;
  /** Подпись под полем в спокойном состоянии. */
  hint?: ReactNode;
  initialText?: string;
  autoFocus?: boolean;
  /** Селектор предка, на который можно бросить файл (карточка чата целиком). */
  dropZone?: string;
  onState?: (s: ComposerState) => void;
}

let seq = 0;
const draftName = (key: string) => `jarvis:draft:${key}`;
const PASTE_NAME = "Вставленный текст.txt";

export function Composer({
  ref, draftKey, placeholder, onSubmit, working, onStop, attachments = true, voice: wantsVoice = true, submitOn = "enter", clearOn = "send", hideSend, canSubmit = true,
  rows = 1, maxHeight = 200, className = "", hint, initialText = "", autoFocus, dropZone, onState,
}: Props) {
  const [text, setText] = useState(initialText);
  const [items, setItems] = useState<Item[]>([]);
  const [sending, setSending] = useState(false);
  const [said, setSaid] = useState("");
  const [view, setView] = useState<AttachmentMeta | null>(null);
  const root = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const aborts = useRef(new Map<string, () => void>());
  const [loaded, setLoaded] = useState(!draftKey);
  const dragging = useFileDrag() && attachments;
  const inbox = useInbox();
  const conn = useStore((s) => s.conn);

  const patch = (key: string, p: Partial<Item>) => setItems((cur) => cur.map((x) => (x.key === key ? { ...x, ...p } : x)));

  const run = async (it: Item) => {
    try {
      const file = await prepare(it.file!);
      patch(it.key, { state: "up", pct: 0, error: undefined });
      const up = upload(file, (pct) => patch(it.key, { pct }));
      aborts.current.set(it.key, up.abort);
      const meta = await up.done;
      patch(it.key, { state: "ready", meta, name: meta.name, size: meta.size });
      setSaid(`Файл ${meta.name} загружен`);
    } catch (e) {
      if ((e as Error).name === "AbortError") return;
      patch(it.key, { state: "error", error: (e as Error).message });
      setSaid(`Файл ${it.name} не принят: ${(e as Error).message}`);
    } finally {
      aborts.current.delete(it.key);
    }
  };

  /** Вложение из черновика: файл ушёл или удалён — молча выпадает; ядро не ответило — чип остаётся с «Повторить». */
  const verify = async (it: Item) => {
    const m = await unsentMeta(it.draftId!);
    if (m === "gone") setItems((cur) => cur.filter((x) => x.key !== it.key));
    else if (m === "error") patch(it.key, { state: "error", error: "Ядро не ответило — файл из черновика не проверен" });
    else patch(it.key, { state: "ready", pct: 100, error: undefined, meta: m, name: m.name, size: m.size });
  };

  const addFiles = (files: File[], pasted?: string) => {
    if (!attachments || !files.length) return;
    const room = LIMITS.perMessage - items.length;
    if (files.length > room) announce({ tone: "amber", title: `В одном сообщении до ${LIMITS.perMessage} вложений`, detail: `Не приложено файлов: ${files.length - Math.max(0, room)}. Отправь их следующим сообщением.` });
    const fresh = files.slice(0, Math.max(0, room)).map((file): Item => ({ key: `a${++seq}`, name: file.name, size: file.size, state: "prep", pct: 0, file, pasted }));
    if (!fresh.length) return;
    setItems((cur) => [...cur, ...fresh]);
    for (const it of fresh) void run(it);
  };

  const remove = (it: Item) => {
    aborts.current.get(it.key)?.();
    const id = it.meta?.id ?? it.draftId;
    if (id) discard(id);
    setItems((cur) => cur.filter((x) => x.key !== it.key));
  };

  const retry = (it: Item) => {
    patch(it.key, { state: "prep", pct: 0, error: undefined });
    void (it.draftId ? verify(it) : run(it));
  };

  const restore = (it: Item) => {
    setText((cur) => (cur ? `${cur}\n${it.pasted}` : it.pasted!));
    remove(it);
    requestAnimationFrame(() => area.current?.focus());
  };

  const dictation = useDictationField({ enabled: wantsVoice, area, text, setText, say: setSaid });
  const { voice } = dictation;

  const uploading = items.some((x) => x.state === "prep" || x.state === "up");
  const broken = items.some((x) => x.state === "error");
  const trimmed = text.trim();
  const ready = (!!trimmed || items.length > 0) && !uploading && !broken && !sending && canSubmit && voice.phase === "idle";

  const submit = async () => {
    if (!ready) return;
    const sent = { text: trimmed, items };
    const instant = clearOn === "send";
    if (instant) {
      setText("");
      setItems([]);
    } else setSending(true);
    const ok = await onSubmit({ text: sent.text, attachments: items.map((x) => x.meta!.id) });
    if (!instant) setSending(false);
    if (ok) {
      if (!instant) {
        setText("");
        setItems([]);
      }
      return;
    }
    // ядро не приняло сообщение: текст и вложения возвращаются, набранное после нажатия остаётся ниже
    if (instant) {
      setText((cur) => (cur.trim() ? `${sent.text}\n${cur}` : sent.text));
      setItems((cur) => [...sent.items, ...cur]);
    }
  };

  useImperativeHandle(ref, () => ({
    focus: () => area.current?.focus(),
    setText: (v) => {
      setText(v);
      requestAnimationFrame(() => {
        const el = area.current;
        el?.focus();
        el?.setSelectionRange(v.length, v.length);
      });
    },
    append: (v) => {
      // Как вставка диктовки: через состояние поля, черновик и автовысота подхватят сами
      const r = appendQuote(text, v);
      setText(r.value);
      requestAnimationFrame(() => {
        const el = area.current;
        el?.focus();
        el?.setSelectionRange(r.caret, r.caret);
        el?.scrollTo({ top: el.scrollHeight });
      });
    },
    addFiles: (files) => addFiles(files),
    submit: () => void submit(),
  }));

  // Автовысота: по содержимому до потолка; после отправки и подстановки текста пересчитывается сама.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(maxHeight, el.scrollHeight)}px`;
  }, [text, maxHeight, dictation.open]);

  useEffect(() => {
    if (autoFocus) requestAnimationFrame(() => area.current?.focus());
  }, [autoFocus]);

  useEffect(() => {
    onState?.({ empty: !text && !items.length, text: trimmed, ready });
  }, [text, items.length, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  // Черновик: текст и уже загруженные вложения переживают перезагрузку страницы. Вложения встают в лоток сразу, до ответа
  // ядра: черновик перезаписывается с первой же правки текста, и непроверенный файл иначе выпал бы из него навсегда.
  useEffect(() => {
    if (!draftKey) return;
    try {
      const d = JSON.parse(localStorage.getItem(draftName(draftKey)) ?? "null") as { text?: unknown; ids?: unknown } | null;
      if (d && typeof d.text === "string" && d.text) setText((cur) => cur || (d.text as string));
      const ids = Array.isArray(d?.ids) ? d.ids.filter((x): x is string => typeof x === "string").slice(0, LIMITS.perMessage) : [];
      const kept = ids.map((id): Item => ({ key: `draft-${id}`, name: "Файл из черновика", size: 0, state: "prep", pct: 0, draftId: id }));
      setItems((cur) => [...kept.filter((k) => !cur.some((x) => x.key === k.key)), ...cur]);
      for (const it of kept) void verify(it);
    } catch {
      // битый черновик — начинаем с пустого поля
    }
    setLoaded(true);
  }, [draftKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Ядро вернулось — непроверенные файлы черновика проверяются сами
  useEffect(() => {
    if (conn === "open") for (const it of items) if (it.state === "error" && it.draftId) retry(it);
  }, [conn]); // eslint-disable-line react-hooks/exhaustive-deps

  // Запись черновика откладывается на 300 мс; поле, которое уходит раньше (переключение вкладки ведущего
  // сразу после набора), дописывает его при размонтировании — иначе набранное пропало бы.
  const pendingDraft = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!draftKey || !loaded) return;
    const save = () => {
      pendingDraft.current = null;
      const ids = items.map((x) => x.meta?.id ?? x.draftId).filter((x) => !!x);
      try {
        if (!text && !ids.length) localStorage.removeItem(draftName(draftKey));
        else localStorage.setItem(draftName(draftKey), JSON.stringify({ text, ids }));
      } catch {
        // хранилище браузера переполнено или выключено — черновик просто не сохранится
      }
    };
    pendingDraft.current = save;
    const t = setTimeout(save, 300);
    return () => clearTimeout(t);
  }, [draftKey, loaded, text, items]);
  useEffect(() => () => pendingDraft.current?.(), []);

  // Переданное с другого места панели: картинка из нижней строки Джарвиса, вопрос, который ядро не приняло.
  useEffect(() => {
    const got = draftKey ? takeParcel(draftKey) : undefined;
    if (!got) return;
    addFiles(got.files);
    if (got.text) setText((cur) => (cur.trim() ? `${got.text}\n${cur}` : got.text));
  }, [inbox, draftKey]); // eslint-disable-line react-hooks/exhaustive-deps

  // Бросить файл можно на всю карточку чата, а не только на поле.
  const addRef = useRef(addFiles);
  addRef.current = addFiles;
  useEffect(() => {
    if (!attachments) return;
    const zone = (dropZone ? root.current?.closest<HTMLElement>(dropZone) : null) ?? root.current;
    if (!zone) return;
    const onDrop = (e: DragEvent) => {
      const files = Array.from(e.dataTransfer?.files ?? []);
      if (!files.length) return;
      e.preventDefault();
      addRef.current(files);
    };
    zone.addEventListener("drop", onDrop);
    return () => zone.removeEventListener("drop", onDrop);
  }, [attachments, dropZone]);
  useEffect(() => {
    const zone = (dropZone ? root.current?.closest<HTMLElement>(dropZone) : null) ?? root.current;
    zone?.classList.toggle("is-dropping", dragging);
    return () => zone?.classList.remove("is-dropping");
  }, [dragging, dropZone]);

  const status = dragging
    ? "Отпусти, чтобы прикрепить"
    : uploading
      ? "Дождись загрузки — потом можно отправить"
      : broken
        ? "Убери файл с ошибкой или нажми «Повторить»"
        : null;

  return (
    <div className="cmp" ref={root} onKeyDown={dictation.onKeyDown}>
      <div className={`composer ${className} ${dragging ? "is-drag" : ""}`}>
        {items.length > 0 && (
          <ul className="att-tray" role="list" aria-label="Вложения сообщения">
            {items.map((it) => {
              const m = it.meta;
              const big = m?.kind === "pdf" && ((m.pages ?? 0) > 30 || m.size > 4 * 1024 * 1024);
              const warn = m?.masked ? "в файле был ключ из хранилища, он заменён на [ключ]" : big ? "займёт заметную часть контекста" : undefined;
              const enc = m?.encoding && m.encoding !== "UTF-8" ? ` · ${m.encoding}` : "";
              return (
                <AttachmentChip
                  key={it.key}
                  name={it.pasted ? "Вставленный текст" : it.name}
                  kind={m?.kind ?? (it.file?.type.startsWith("image/") ? "image" : "file")}
                  sub={m ? `${sizeText(m.size)} · ${kindText(m)}${enc}` : sizeText(it.size)}
                  state={it.state}
                  pct={it.pct}
                  error={it.error}
                  thumb={m?.kind === "image" ? rawUrl(m.id) : undefined}
                  warn={warn}
                  onOpen={m?.kind === "image" ? () => setView(m) : undefined}
                  onRetry={it.state === "error" && (it.file || it.draftId) ? () => retry(it) : undefined}
                  onRestore={it.pasted ? () => restore(it) : undefined}
                  onRemove={() => remove(it)}
                />
              );
            })}
          </ul>
        )}
        <div className={`composer-row ${dictation.open ? `is-voice ${text ? "" : "is-empty"}` : dictation.used ? "is-return" : ""}`}>
          {attachments && (
            <>
              <button type="button" className="composer-clip" onClick={() => picker.current?.click()} aria-label="Прикрепить файл" data-tip="Прикрепить файл">
                <Paperclip size={16} />
              </button>
              <input
                ref={picker}
                type="file"
                multiple
                hidden
                tabIndex={-1}
                onChange={(e) => {
                  addFiles(Array.from(e.target.files ?? []));
                  e.target.value = "";
                }}
              />
            </>
          )}
          <textarea
            ref={area}
            rows={rows}
            value={text}
            placeholder={placeholder}
            readOnly={dictation.open}
            onChange={(e) => {
              setText(e.target.value);
              // владелец пошёл дальше руками: заметка диктовки (и отменённая запись при ней) больше не нужна
              if (voice.note) voice.dismiss();
            }}
            onPaste={(e) => {
              if (!attachments) return;
              const files = Array.from(e.clipboardData.files);
              if (files.length) {
                e.preventDefault();
                return addFiles(files);
              }
              const pasted = e.clipboardData.getData("text/plain");
              if (pasted.length > LIMITS.pasteChars) {
                e.preventDefault();
                addFiles([new File([pasted], PASTE_NAME, { type: "text/plain" })], pasted);
              }
            }}
            onKeyDown={(e) => {
              // Enter во время набора через IME подтверждает слово, а не отправляет сообщение
              if (e.key !== "Enter" || e.nativeEvent.isComposing || dictation.open) return;
              const go = submitOn === "enter" ? !e.shiftKey && !e.ctrlKey && !e.metaKey : e.ctrlKey || e.metaKey;
              if (!go) return;
              e.preventDefault();
              e.stopPropagation();
              void submit();
            }}
          />
          {dictation.available && <MicButton voice={voice} onStart={dictation.start} />}
          {!hideSend &&
            (working && onStop ? (
              <button type="button" className="composer-btn is-stop" onClick={onStop} aria-label="Прервать ход" data-tip-end data-tip="Прервать ход">
                <CircleStop size={16} />
              </button>
            ) : (
              <button type="button" className="composer-btn" onClick={() => void submit()} disabled={!ready} aria-label="Отправить" data-tip-end data-tip={status ?? undefined}>
                <ArrowUp size={16} />
              </button>
            ))}
        </div>
        <AnimatePresence initial={false} mode={dictation.tall ? "sync" : "popLayout"} custom={dictation.tall}>
          {dictation.open && <VoiceBar key="voice" voice={voice} tall={dictation.tall} />}
        </AnimatePresence>
      </div>
      <ComposerHint voice={voice} dragging={dragging} status={status} hint={hint} />
      <span className="sr-only" aria-live="polite">
        {said}
      </span>
      <ActionView detail={view ? { kind: "image", file: view } : null} onClose={() => setView(null)} />
    </div>
  );
}

/** Подпись под полем по умолчанию: как приложить файл. */
export const ATTACH_HINT = "Ctrl+V — скриншот · перетащи файл";
