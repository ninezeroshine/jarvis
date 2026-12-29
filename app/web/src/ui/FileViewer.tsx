// Окно просмотрщика: одно на всю панель. Открыть файл — openFile, openAttachment (lib/files.ts); содержимое — viewer/FileView.tsx,
// оно грузится с первым открытым файлом. Окно — нативный <dialog>: ловушку фокуса и Esc даёт платформа.
import { X } from "lucide-react";
import { Component, Suspense, lazy, useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { backFile, closeFile, onHistory, useOpenFiles } from "../lib/files.ts";
import { touch } from "../lib/phone.ts";
import { ShareBar } from "./ShareBar.tsx";
import { calm, watchTaps } from "./viewer/grow.ts";

const FileView = lazy(() => import("./viewer/FileView.tsx"));

export function FileViewer() {
  const stack = useOpenFiles();
  const top = stack.at(-1);
  const dialog = useRef<HTMLDialogElement>(null);
  const open = !!top;
  useEffect(() => {
    if (!open || dialog.current?.open) return;
    dialog.current?.showModal();
    // Само окно отдало бы фокус первой кнопке шапки
    dialog.current?.querySelector<HTMLElement>(".fv-body")?.focus({ preventScroll: true });
  }, [open]);
  useEffect(() => {
    window.addEventListener("popstate", onHistory);
    return () => window.removeEventListener("popstate", onHistory);
  }, []);
  useEffect(watchTaps, []);
  // Первый файл открывается так же быстро, как второй: кусок просмотрщика едет, пока страница стоит без дела
  useEffect(() => {
    const t = setTimeout(() => void import("./viewer/FileView.tsx").catch(() => undefined), 3000);
    return () => clearTimeout(t);
  }, []);
  // Файл передают и из меню карточки, без окна; открытое окно закрыло бы полосу собой, поэтому в нём своя
  if (!top) return createPortal(<ShareBar />, document.body);
  const source = top.list[top.at]!;
  // Окно тает, а не пропадает рывком; второе «закрыть» посреди этого ничего не добавит
  const close = () => {
    const el = dialog.current!;
    if (el.classList.contains("is-closing")) return;
    el.classList.add("is-closing");
    const done = () => (el.classList.remove("is-closing"), el.close());
    el.animate({ opacity: [1, 0] }, { duration: calm() ? 0 : 140, easing: "ease-out", fill: "forwards" }).finished.then(done, done);
  };
  return createPortal(
    <dialog
      ref={dialog}
      className="lightbox lightbox-file"
      aria-label={`Файл ${source.from === "disk" ? source.path : source.file.name}`}
      // Жест «назад» Android отдаёт окну, а не истории: из файла, открытого из файла, он ведёт на шаг назад
      onCancel={(e) => {
        e.preventDefault();
        if (touch() && stack.length > 1) backFile();
        else close();
      }}
      onClose={closeFile}
    >
      <Broken key={stack.length} close={close}>
        <Suspense fallback={<div className="fv" />}>
          <FileView opened={top} close={close} back={stack.length > 1 ? backFile : undefined} />
        </Suspense>
      </Broken>
      <ShareBar />
    </dialog>,
    document.body,
  );
}

/** Кусок просмотрщика не загрузился (панель обновили под открытой страницей) или вид упал: лента под окном цела. */
class Broken extends Component<{ close: () => void; children: ReactNode }, { bad: boolean }> {
  override state = { bad: false };
  static getDerivedStateFromError = () => ({ bad: true });
  override render() {
    if (!this.state.bad) return this.props.children;
    return (
      <div className="fv">
        <div className="fv-miss" role="alert">
          <b>Просмотр не открылся</b>
          <span>Панель могла обновиться, пока эта страница была открыта. Обнови страницу и открой файл ещё раз.</span>
          <div className="fv-ways">
            <button type="button" className="btn btn-sm" onClick={() => location.reload()}>
              Обновить страницу
            </button>
            <button type="button" className="btn btn-ghost btn-sm" onClick={this.props.close}>
              <X /> Закрыть
            </button>
          </div>
        </div>
      </div>
    );
  }
}
