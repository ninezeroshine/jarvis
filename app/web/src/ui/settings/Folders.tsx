// Папки: где лежат проекты и память. Путь вводится текстом, годится ли он, решает ядро и отвечает словами у строки.
import { FolderPlus, X } from "lucide-react";
import { useId, useState } from "react";
import type { FolderState, FoldersView, ProjectSummary, Settings } from "../../lib/types.ts";
import { addFolder, memoryChange, memoryPlan, memoryProject } from "../../lib/settings.ts";
import { loadSnapshot, useStore } from "../../lib/store.ts";
import { SnapshotWait } from "../SnapshotWait.tsx";
import { RowStatus, useRowSave } from "./save.tsx";

type Saved = (s: Settings) => void;
const NONE: ProjectSummary[] = [];

/** Папок в снимке нет: он ещё не пришёл (или не пришёл вовсе) — или ядро старое и папок не присылает. */
function NoFolders({ what }: { what: string }) {
  if (useStore((s) => !!s.snap)) return <p className="set-calm">Перезапусти ядро, чтобы увидеть {what}.</p>;
  return (
    <SnapshotWait title="Папки не загрузились">
      <p className="set-calm" role="status">
        Загружаю…
      </p>
    </SnapshotWait>
  );
}

/**
 * busy — предыдущая правка ещё сохраняется: набирать можно, отправить нельзя. onAdd отвечает причиной отказа или null,
 * warn — предупреждением о набранном пути: отправить его можно.
 */
function FolderInput({ label, submit, busy, warn, onAdd, onCancel }: { label: string; submit: string; busy: boolean; warn?: (path: string) => string | null; onAdd: (path: string) => Promise<string | null>; onCancel?: () => void }) {
  const [path, setPath] = useState("");
  const [error, setError] = useState<string | null>(null);
  const id = useId();
  const send = async () => {
    const bad = await onAdd(path);
    setError(bad);
    if (bad === null) setPath("");
  };
  return (
    <form
      className="folder-add"
      onSubmit={(e) => {
        e.preventDefault();
        void send();
      }}
    >
      <input
        className="set-input mono"
        value={path}
        onChange={(e) => {
          setPath(e.target.value);
          setError(null);
        }}
        aria-label={label}
        aria-invalid={!!error}
        aria-describedby={error ? id : undefined}
        placeholder="C:\Projects"
        spellCheck={false}
        autoComplete="off"
      />
      <button type="submit" className="btn btn-sm" disabled={busy || !path.trim()}>
        <FolderPlus size={12} /> {submit}
      </button>
      {onCancel && (
        <button type="button" className="btn btn-ghost btn-sm" onClick={onCancel}>
          Отмена
        </button>
      )}
      {error && (
        <span id={id} className="amber" role="alert">
          {error}
        </span>
      )}
      {warn && (
        <span className="amber" role="status">
          {warn(path)}
        </span>
      )}
    </form>
  );
}

/**
 * Список папок одного вида. Правка уходит сразу и целым списком, а список собирается из снимка: пока ядро пересобирает
 * проекты и снимок не пришёл, следующая правка вернула бы только что убранную папку. Поэтому до ответа список ждёт.
 */
export function FolderList({ kind, onSaved }: { kind: "roots" | "dirs"; onSaved?: Saved }) {
  const folders = useStore((s) => s.snap?.folders);
  const { said, save, busy } = useRowSave(onSaved, loadSnapshot);
  if (!folders) return <NoFolders what="папки" />;
  const list: FolderState[] = folders[kind];
  const store = async (next: string[]) => !busy && !!(await save(kind === "roots" ? { projectRoots: next } : { projectDirs: next }));
  const paths = list.map((f) => f.path);
  return (
    <div className="folders">
      {list.length > 0 && (
        <ul>
          {list.map((f) => (
            <li key={f.path}>
              <span className={`dot ${f.ok ? "dot-lime" : "dot-amber"}`} aria-hidden />
              <code>{f.path}</code>
              {f.note && <span className={f.ok ? "faint" : "amber"}>{f.note}</span>}
              <button type="button" className="btn-icon" aria-disabled={busy || undefined} onClick={() => void store(paths.filter((p) => p !== f.path))} aria-label={`Убрать папку ${f.path} из списка`} data-tip="Убрать из списка. На диске ничего не удаляется" data-tip-end="">
                <X size={13} />
              </button>
            </li>
          ))}
        </ul>
      )}
      <FolderInput
        label={kind === "roots" ? "Путь к папке, где лежат проекты" : "Путь к папке отдельного проекта"}
        submit="Добавить папку"
        busy={busy}
        onAdd={async (raw) => {
          const r = addFolder(paths, raw);
          if ("error" in r) return r.error;
          // Отказ ядра виден в строке ниже, а набранный путь остаётся в поле
          return (await store(r.next)) ? null : "";
        }}
      />
      <RowStatus said={said} />
    </div>
  );
}

const FROM: Record<FoldersView["memoryFrom"], string> = {
  env: "Путь задан переменной JARVIS_MEMORY, поэтому здесь его не сменить",
  settings: "Выбрано тобой",
  repo: "Лежит рядом с кодом Jarvis",
  default: "Обычное место",
};

const NO_CARDS = (name: string) => `Это папка проекта «${name}»: Джарвис будет писать в неё сам, без карточек.`;

/** Папка памяти. Выбранный путь начнёт работать после перезапуска ядра; до него выбор виден рядом с нынешней папкой и отменяется. */
export function MemoryFolder({ s, onSaved }: { s: Settings; onSaved?: Saved }) {
  const folders = useStore((st) => st.snap?.folders);
  const projects = useStore((st) => st.snap?.projects) ?? NONE;
  const { said, save, busy } = useRowSave(onSaved, loadSnapshot);
  const [edit, setEdit] = useState(false);
  if (!folders) return <NoFolders what="папку памяти" />;
  const { pending, keep } = memoryPlan(folders, s.memoryDir);
  const warn = (dir: string) => {
    const name = memoryProject(dir, projects);
    return name && NO_CARDS(name);
  };
  const store = async (dir: string) => {
    if (busy || !(await save({ memoryDir: dir }))) return "";
    setEdit(false);
    return null;
  };
  return (
    <div className="folders">
      <ul>
        <li>
          <code>{folders.memory}</code>
          <span className="faint">{FROM[folders.memoryFrom]}</span>
          {folders.memoryFrom !== "env" && !edit && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setEdit(true)}>
              Сменить
            </button>
          )}
          {folders.memoryFrom === "settings" && pending !== "" && !edit && (
            <button type="button" className="btn btn-ghost btn-sm" aria-disabled={busy || undefined} onClick={() => void store("")}>
              Вернуть обычное место
            </button>
          )}
        </li>
      </ul>
      {folders.memoryProblem && (
        <p className="amber" role="status">
          {folders.memoryProblem}
        </p>
      )}
      {edit && <p className="faint">Заметки сами не переедут: скопируй их в новую папку. Разговоры Джарвиса и помощников начнутся заново.</p>}
      {edit && (
        <FolderInput
          label="Новая папка памяти"
          submit="Сохранить"
          busy={busy}
          warn={warn}
          onCancel={() => setEdit(false)}
          onAdd={async (raw) => {
            const r = memoryChange(folders, s.memoryDir, raw);
            return "error" in r ? r.error : store(r.dir);
          }}
        />
      )}
      {pending !== null && (
        <div className="folders-next">
          <p className="amber" role="status">
            Перезапусти ядро кнопкой питания в верхней строке — и память будет {pending ? <code>{pending}</code> : "на обычном месте"}. До этого скопируй туда заметки из прежней папки: сами они не переедут. Разговоры Джарвиса и помощников начнутся заново. {warn(pending)}
          </p>
          <button type="button" className="btn btn-sm" aria-disabled={busy || undefined} onClick={() => void store(keep)}>
            Оставить прежнюю папку
          </button>
        </div>
      )}
      <RowStatus said={said} />
    </div>
  );
}
