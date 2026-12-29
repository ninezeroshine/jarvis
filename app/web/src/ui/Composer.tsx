// Единое поле ввода панели: текст с автовысотой, лоток вложений, скрепка, вставка из буфера, перетаскивание,
// кнопка отправки или остановки и черновик. Стоит на главном экране, в боковой панели, на странице запуска
// и в окне новой сессии. Возврат текста и вложений при отказе ядра — здесь, а не в каждом экране.
// Диктовка подключена хуком useDictationField.ts, подпись под полем — ComposerHint.tsx.
import { ArrowUp, CircleStop, Paperclip } from "lucide-react";
import { AnimatePresence } from "motion/react";
import { useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type Ref } from "react";
import type { AttachmentMeta, RunItem, TurnPicked } from "../lib/types.ts";
import { LIMITS, discard, kindText, prepare, sizeText, takeParcel, unsentMeta, upload, useFileDrag, useInbox } from "../lib/attachments.ts";
import { attachmentThumb, openAttachment } from "../lib/files.ts";
import { announce, useStore } from "../lib/store.ts";
import { readDraft, sendId, sentBack, sentDone, sentKeep, sentReturned, sentTake, useSentBack, writeDraft } from "../lib/draft.ts";
import { putHint, tokenAt, useHints, type Hint } from "../lib/find.ts";
import { appendQuote } from "../lib/insert.ts";
import { escTaken } from "../lib/layers.ts";
import { atDesk, touch } from "../lib/phone.ts";
import { AttachmentChip } from "./AttachmentChip.tsx";
import { ComposerHint } from "./ComposerHint.tsx";
import { HintList } from "./HintList.tsx";
import { MicButton, VoiceBar } from "./Dictation.tsx";
import { useDictationField } from "./useDictationField.ts";

export interface ComposerMessage {
  text: string;
  attachments: string[];
  /** Номер отправки: повтор того же сообщения несёт прежний, и ядро не выполнит его дважды. */
  sendId?: string;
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
  /** Лента разговора: реплика, которую программа не приняла, возвращается отсюда в поле. */
  history?: readonly RunItem[];
  /** Вместе с такой репликой вернулся выбор на её ход: «Подумать глубже», «Быстро», снятый Ultra Code. */
  onReturned?: (pick: TurnPicked) => void;
  /** Откуда пишут («project=…&model=…», «session=…&model=…», «run=…»): по нему ядро называет файлы для «@» и команды для «/». Нет — подсказок нет. */
  suggest?: string;
  placeholder: string;
  /** true — сообщение принято. false — текст и вложения возвращаются в поле. */
  onSubmit: (m: ComposerMessage) => Promise<boolean>;
  /** Идёт ход: с пустым полем кнопка — «Прервать», с набранным — «Отправить», а «Прервать» стоит рядом. Esc дважды прерывает. */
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
/** Сколько первое нажатие Esc ждёт второго. */
const ESC_MS = 2500;
/** После отправки «Прервать» встаёт на место «Отправить»: второй щелчок двойного нажатия не должен оборвать ход. */
const AFTER_SEND_MS = 600;
const PASTE_NAME = "Вставленный текст.txt";
/** По чему видно, что сообщение то же самое: поле, текст и вложения. */
const messageKey = (field: string | undefined, text: string, ids: readonly string[]) => JSON.stringify([field, text, ids]);

export function Composer({
  ref, draftKey, history, onReturned, suggest, placeholder, onSubmit, working, onStop, attachments = true, voice: wantsVoice = true, submitOn = "enter", clearOn = "send", hideSend, canSubmit = true,
  rows = 1, maxHeight = 200, className = "", hint, initialText = "", autoFocus, dropZone, onState,
}: Props) {
  const [text, setText] = useState(initialText);
  const [items, setItems] = useState<Item[]>([]);
  const [sending, setSending] = useState(false);
  const [said, setSaid] = useState("");
  const root = useRef<HTMLDivElement>(null);
  const area = useRef<HTMLTextAreaElement>(null);
  const picker = useRef<HTMLInputElement>(null);
  const aborts = useRef(new Map<string, () => void>());
  const [loaded, setLoaded] = useState(!draftKey);
  const dragging = useFileDrag() && attachments;
  const inbox = useInbox();
  const back = useSentBack();
  /** Чьё поле сейчас на экране; null — его уже нет. */
  const hereKey = useRef<string | null>(null);
  useEffect(() => {
    hereKey.current = draftKey ?? null;
    return () => void (hereKey.current = null);
  }, [draftKey]);
  const conn = useStore((s) => s.conn);
  const stoppable = !!working && !!onStop;
  /** Esc нажат один раз: ждём второго, подпись под полем говорит, что он сделает. */
  const [escArmed, setEscArmed] = useState(false);
  const sentAt = useRef(0);
  /** Не принятое ядром: ответ мог и потеряться, поэтому то же самое сообщение уйдёт с тем же номером. */
  const failed = useRef<{ id: string; what: string } | null>(null);
  useEffect(() => {
    if (!escArmed) return;
    const t = setTimeout(() => setEscArmed(false), ESC_MS);
    return () => clearTimeout(t);
  }, [escArmed]);
  useEffect(() => {
    if (!stoppable) setEscArmed(false);
  }, [stoppable]);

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

  // Подсказки «@» и «/»: открыты, пока набирается слово со знаком; Esc прячет их до следующего такого слова
  const hintsId = useId();
  const [focused, setFocused] = useState(false);
  const [caret, setCaret] = useState<number | null>(null);
  const [sel, setSel] = useState(0);
  const typed = suggest && focused && !dictation.open && caret !== null ? tokenAt(text, caret) : null;
  const typedKey = typed ? typed.kind + typed.at : "";
  const [hiddenKey, setHiddenKey] = useState("");
  const token = typedKey === hiddenKey ? null : typed;
  const { hints, state: hintsState, cut, note } = useHints(suggest, token);
  const hintsNote = !token || hintsState === "off" ? undefined : hintsState === "busy" ? "Читаю список…" : hintsState === "error" ? "Список не пришёл: ядро не ответило" : token.kind === "@" && !hints.length ? "Такого файла в проекте нет" : cut ? "Проект большой: ищу не по всем файлам" : undefined;
  const hintsOpen = !!token && (hints.length > 0 || !!hintsNote || !!note);
  useEffect(() => {
    if (!typedKey) setHiddenKey("");
  }, [typedKey]);
  useEffect(() => setSel(0), [typedKey, token?.q]);
  const pickHint = (h: Hint) => {
    if (h.blocked) return;
    const r = putHint(text, caret!, token!, h.put);
    setText(r.value);
    setCaret(r.caret);
    requestAnimationFrame(() => {
      area.current?.focus();
      area.current?.setSelectionRange(r.caret, r.caret);
    });
  };
  /** Клавиша открытому списку: true — забрал. Esc закрывает только его и первым из двух для «Прервать» не считается. */
  const hintKey = (e: KeyboardEvent<HTMLTextAreaElement>): boolean => {
    if (!hintsOpen || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return false;
    const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
    if (e.key === "Escape") setHiddenKey(typedKey);
    else if (!hints.length) return false;
    else if (step) setSel((sel + step + hints.length) % hints.length);
    else if (e.key === "Enter" || e.key === "Tab") pickHint(hints[sel] ?? hints[0]!);
    else return false;
    setEscArmed(false);
    e.preventDefault();
    e.stopPropagation();
    return true;
  };

  const uploading = items.some((x) => x.state === "prep" || x.state === "up");
  const broken = items.some((x) => x.state === "error");
  const trimmed = text.trim();
  const ready = (!!trimmed || items.length > 0) && !uploading && !broken && !sending && canSubmit && voice.phase === "idle";

  const submit = async () => {
    if (!ready) return;
    const sent = { text: trimmed, items };
    const instant = clearOn === "send";
    sentAt.current = Date.now();
    const attachments = items.map((x) => x.meta!.id);
    const what = messageKey(draftKey, sent.text, attachments), id = failed.current?.what === what ? failed.current.id : sendId();
    failed.current = null;
    // Отказ бывает поздним: до ответа отправленное лежит под ключом поля и переживает его уход с экрана
    const kept = instant ? draftKey : undefined;
    if (kept) sentKeep(kept, { text: sent.text, ids: attachments }, id);
    if (instant) {
      setText("");
      setItems([]);
    } else setSending(true);
    const ok = await onSubmit({ text: sent.text, attachments, sendId: id }).catch(() => false);
    if (!instant) setSending(false);
    if (kept) {
      if (!ok && hereKey.current !== kept) return sentBack(id);
      sentDone(kept, id);
    }
    if (!ok) failed.current = { id, what };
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
  // Ширина тоже меняет число строк: список помощников свернули, окно сузили.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    let width = 0;
    const fit = () => {
      width = el.clientWidth;
      el.style.height = "auto";
      el.style.height = `${Math.min(maxHeight, el.scrollHeight)}px`;
    };
    fit();
    const watch = new ResizeObserver(() => el.clientWidth !== width && fit());
    watch.observe(el);
    return () => watch.disconnect();
  }, [text, maxHeight, dictation.open]);

  useEffect(() => {
    if (autoFocus) requestAnimationFrame(() => area.current?.focus());
  }, [autoFocus]);

  useEffect(() => {
    onState?.({ empty: !text && !items.length, text: trimmed, ready });
  }, [text, items.length, ready]); // eslint-disable-line react-hooks/exhaustive-deps

  /** Вложения по id — обратно в лоток; целы ли они, скажет ядро. */
  const putBack = (ids: string[]) => {
    const kept = ids.slice(0, LIMITS.perMessage).map((id): Item => ({ key: `draft-${id}`, name: "Файл из черновика", size: 0, state: "prep", pct: 0, draftId: id }));
    if (!kept.length) return;
    setItems((cur) => [...kept.filter((k) => !cur.some((x) => x.key === k.key)), ...cur]);
    for (const it of kept) void verify(it);
  };

  // Черновик: текст и уже загруженные вложения переживают перезагрузку страницы. Вложения встают в лоток сразу, до ответа
  // ядра: черновик перезаписывается с первой же правки текста, и непроверенный файл иначе выпал бы из него навсегда.
  useEffect(() => {
    if (!draftKey) return;
    const d = readDraft(draftKey);
    if (d.text) setText((cur) => cur || d.text);
    putBack(d.ids);
    setLoaded(true);
  }, [draftKey]); // eslint-disable-line react-hooks/exhaustive-deps
  // Программа отказалась начать ход уже после ответа ядра: реплика лежит в ленте с отметкой и идёт тем же путём, что отказ ядра
  useEffect(() => {
    if (draftKey && history) sentReturned(draftKey, history);
  }, [draftKey, history]);
  // Непринятое возвращается в своё поле, где бы владелец ни был в момент отказа; набранное с тех пор остаётся ниже
  useEffect(() => {
    const d = draftKey ? sentTake(draftKey) : null;
    if (!d) return;
    if (d.text) setText((cur) => (cur.trim() ? `${d.text}\n${cur}` : d.text));
    putBack(d.ids);
    if (d.pick) onReturned?.(d.pick);
    if (d.id) failed.current = { id: d.id, what: messageKey(draftKey, d.text, d.ids) };
  }, [back, draftKey]); // eslint-disable-line react-hooks/exhaustive-deps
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
      writeDraft(draftKey, text, items.map((x) => x.meta?.id ?? x.draftId).filter((x) => !!x) as string[]);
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
    : escArmed
      ? "Esc ещё раз — прервать ход"
      : uploading
        ? "Дождись загрузки — потом можно отправить"
        : broken
          ? "Убери файл с ошибкой или нажми «Повторить»"
          : null;

  /**
   * Esc в поле при идущем ходе: первое нажатие предупреждает, второе подряд прерывает — случайное ничего не стоит. Удержание
   * клавиши вторым нажатием не считается, любая другая клавиша снимает ожидание. Меню, окну и боковой панели Esc нужнее.
   */
  const onEscape = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key !== "Escape") return setEscArmed(false);
    if (!stoppable || e.repeat || e.nativeEvent.isComposing || dictation.open || escTaken()) return;
    if (escArmed) {
      setEscArmed(false);
      setSaid("Прерываю ход");
      onStop();
    } else {
      setEscArmed(true);
      setSaid("Нажми Esc ещё раз, чтобы прервать ход");
    }
  };
  const filled = !!trimmed || items.length > 0;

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
                  {...(m ? attachmentThumb(m) : {})}
                  warn={warn}
                  onOpen={m ? () => openAttachment(m) : undefined}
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
            aria-autocomplete={suggest ? "list" : undefined}
            aria-controls={hintsOpen && hints.length ? hintsId : undefined}
            aria-activedescendant={hintsOpen && hints.length ? `${hintsId}-${sel}` : undefined}
            onFocus={() => setFocused(true)}
            onSelect={(e) => setCaret(e.currentTarget.selectionStart === e.currentTarget.selectionEnd ? e.currentTarget.selectionStart : null)}
            onChange={(e) => {
              setText(e.target.value);
              setCaret(e.target.selectionStart);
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
            // Ушёл из поля (открыл файл, окно) — следующий Esc здесь снова первый
            onBlur={() => {
              setEscArmed(false);
              setFocused(false);
            }}
            onKeyDown={(e) => {
              if (hintKey(e)) return;
              onEscape(e);
              // Enter во время набора через IME подтверждает слово, а не отправляет сообщение
              if (e.key !== "Enter" || e.nativeEvent.isComposing || dictation.open) return;
              // На экранной клавиатуре Shift+Enter нет: Enter там — новая строка, отправляет кнопка
              if (submitOn === "enter" && touch()) return;
              const go = submitOn === "enter" ? !e.shiftKey && !e.ctrlKey && !e.metaKey : e.ctrlKey || e.metaKey;
              if (!go) return;
              e.preventDefault();
              e.stopPropagation();
              void submit();
            }}
          />
          {dictation.available && <MicButton voice={voice} onStart={dictation.start} />}
          {!hideSend && stoppable && (
            <button
              type="button"
              className="composer-btn is-stop"
              onClick={() => Date.now() - sentAt.current > AFTER_SEND_MS && onStop()}
              aria-label="Прервать ход"
              data-tip-end
              data-tip={root.current?.closest(".drawer") ? "Прервать ход" : "Прервать ход · Esc дважды"}
            >
              <CircleStop size={16} />
            </button>
          )}
          {!hideSend && (!stoppable || filled) && (
            <button type="button" className="composer-btn" onClick={() => void submit()} disabled={!ready} aria-label="Отправить" data-tip-end data-tip={status ?? (stoppable ? "Отправить — уйдёт следующим" : undefined)}>
              <ArrowUp size={16} />
            </button>
          )}
        </div>
        <AnimatePresence initial={false} mode={dictation.tall ? "sync" : "popLayout"} custom={dictation.tall}>
          {dictation.open && <VoiceBar key="voice" voice={voice} tall={dictation.tall} />}
        </AnimatePresence>
      </div>
      {hintsOpen && <HintList id={hintsId} kind={token.kind} hints={hints} sel={sel} note={hintsNote ?? note} anchor={root} onSelect={setSel} onPick={pickHint} />}
      <ComposerHint voice={voice} dragging={dragging} status={status} hint={hint} />
      <span className="sr-only" aria-live="polite">
        {said}
      </span>
    </div>
  );
}

/** Подпись под полем по умолчанию: как приложить файл. */
export const ATTACH_HINT = atDesk("Ctrl+V — скриншот · перетащи файл", "Скрепка — фото или файл");
