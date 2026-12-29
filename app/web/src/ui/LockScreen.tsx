// Экран замка у панели, открытой издалека: прошёл час без касаний, и содержимое закрыто (lib/lock.ts прячет его раньше, чем
// этот экран успевает появиться). Окно — нативный <dialog> поверх всего, в том числе поверх открытого файла; под ним страница
// осталась как была. Закрыть его, не отперев, нельзя.
import { Loader2 } from "lucide-react";
import { useEffect, useRef, type SubmitEvent } from "react";
import { createPortal } from "react-dom";
import { unlock, useLock, type Lock } from "../lib/lock.ts";

const DOING = { finger: "Жду подтверждения на устройстве", password: "Проверяю", ask: "Проверяю, заперт ли вход" };

export function LockScreen() {
  const lock = useLock();
  const dialog = useRef<HTMLDialogElement>(null);
  const shut = lock !== null;
  useEffect(() => {
    const d = dialog.current;
    if (!d) return;
    if (!shut) return d.close();
    const raise = () => (d.close(), d.showModal());
    raise();
    // «Назад» и второй Esc закрывают окно и без разрешения, а вместе с ним — и окно под замком: файл, правку. Замок встаёт
    // снова, окно под ним — тоже, и о закрытии оно не узнаёт. Запретить это через closedby нельзя: тогда «Назад» достался бы
    // прямо тому, что под замком
    const forced = new Set<HTMLDialogElement>();
    const gone = new AbortController();
    const on = (type: string, fn: (w: HTMLDialogElement, e: Event) => void) =>
      document.addEventListener(type, (e) => e.target instanceof HTMLDialogElement && fn(e.target, e), { capture: true, signal: gone.signal });
    on("cancel", (w, e) => {
      e.preventDefault();
      if (w === d) return;
      e.stopPropagation();
      if (!e.defaultPrevented) forced.add(w);
    });
    on("close", (w, e) => {
      if (w !== d && !forced.delete(w)) return;
      e.stopPropagation();
      if (!w.open) w.showModal();
      if (w !== d) raise();
    });
    // Окно, которое открылось уже под замком, встало поверх него
    on("toggle", (w) => w !== d && w.open && raise());
    return () => gone.abort();
  }, [shut]);
  return createPortal(
    <dialog ref={dialog} className="lock" aria-labelledby="lock-title">
      {lock && <Body lock={lock} />}
    </dialog>,
    document.body,
  );
}

function Body({ lock: { by, busy, said } }: { lock: Lock }) {
  const password = by === "password";
  const submit = (e: SubmitEvent<HTMLFormElement>) => {
    e.preventDefault();
    void unlock(password ? String(new FormData(e.currentTarget).get("password")) : undefined);
  };
  return (
    <form onSubmit={submit}>
      <svg viewBox="0 0 32 32" width="48" height="48" aria-hidden="true">
        <rect width="32" height="32" rx="9" fill="var(--bg-2)" />
        <circle cx="16" cy="16" r="5" fill="var(--lime)" />
      </svg>
      <h1 id="lock-title">{by === null ? "Jarvis закрыт" : password ? "Введи пароль" : "Приложи палец"}</h1>
      <p>{by === null ? "Тебя не было больше часа, поэтому содержимое спрятано." : "Прошёл час без действий, и Jarvis заперся. Недописанное сообщение и место в разговоре целы."}</p>
      {password && (
        <>
          <input name="username" autoComplete="username" value="Jarvis" readOnly hidden />
          <input className="set-input" name="password" type="password" autoComplete="current-password" maxLength={200} required autoFocus aria-label="Пароль" />
        </>
      )}
      <button type="submit" className="btn btn-primary" aria-disabled={busy || undefined}>
        {busy && <Loader2 className="spin" />} {by === null && !busy ? "Проверить ещё раз" : "Отпереть"}
      </button>
      <p className={said ? "coral" : "faint"} role="status">{said ?? (busy ? DOING[by ?? "ask"] : "")}</p>
      {by !== null && <a className="link" href={`/auth/${location.hash}`}>Войти иначе</a>}
    </form>
  );
}
