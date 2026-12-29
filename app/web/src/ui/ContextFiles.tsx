// «Что знает новый разговор»: правила и память, которые получит каждая программа в этом проекте, и правка файла на месте.
// Набор собирает ядро (core/context-files.ts); здесь только показ и окно правки.
import { ChevronDown, Copy, FileText, Loader2, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { getOwn, projectUrl, useOwn } from "../lib/actions.ts";
import { post } from "../lib/control.ts";
import type { ContextFile, ContextSet } from "../lib/types.ts";
import { compact, plural } from "../lib/format.ts";
import { announce, useStore } from "../lib/store.ts";
import { LoadError, Segmented } from "./primitives.tsx";

const LOAD: Record<ContextFile["load"], string> = { start: "сразу", part: "частично", demand: "по требованию", off: "не читает" };
const ENGINE: Partial<Record<ContextSet["program"], string>> = { codex: "codex", gemini: "antigravity" };
/** Столько файлов «по требованию» видно сразу: у памяти их бывают десятки. */
const DEMAND_SHOWN = 2;

const size = (bytes: number) => (bytes < 1024 ? `${bytes} Б` : `${(bytes / 1024).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} КБ`);
const tokens = (n: number) => `≈${compact(n)} ${n >= 1000 ? "токенов" : plural(n, ["токен", "токена", "токенов"])}`;

export function ContextFiles({ id }: { id: string }) {
  const [rev, setRev] = useState(0);
  const { data, error, reload } = useOwn<{ sets: ContextSet[] }>(projectUrl(id, "context"), rev);
  const [program, setProgram] = useState<ContextSet["program"]>("claude");
  const [open, setOpen] = useState<ContextFile | null>(null);
  const engines = useStore((s) => s.snap?.settings?.engineList);
  const set = data?.sets.find((s) => s.program === program);
  const off = (p: ContextSet["program"]) => engines?.some((e) => e.id === ENGINE[p] && !e.on);
  const reads = (s: ContextSet) => s.files.some((f) => f.path === open?.path && f.load !== "off");

  return (
    <section className="card" id="pp-context">
      <div className="card-head">
        <div className="card-title">Что знает новый разговор</div>
        {!!set?.tokens && <span className="card-meta" data-tip="Столько места правила и память займут до первого сообщения. Оценка по длине текста." data-tip-end>{tokens(set.tokens)}</span>}
      </div>
      {error && <LoadError title="Список не прочитан" error={error} onRetry={reload} stale={!!data} />}
      {!data && !error && <div className="skel" style={{ height: 160 }} />}
      {data && set && (
        <>
          <Segmented value={program} onChange={setProgram} items={data.sets.map((s) => ({ value: s.program, label: s.title }))} ariaLabel="Для какой программы показать" />
          <p className="faint cx-note">
            {off(program) && `${set.title} сейчас выключен в настройках. `}
            {set.note}
          </p>
          <Files key={program} files={set.files} onOpen={setOpen} />
          {set.leads && set.leads.length > 0 && (
            <>
              <h3 className="cx-lead">Что получает сам Джарвис или помощник</h3>
              <p className="faint cx-note">Его разговор идёт в папке памяти, поэтому набор не тот, что у исполнителя на той же программе.</p>
              {set.leads.map((s) => (
                <section key={s.program} aria-label={s.title}>
                  <div className="cx-lead-head">
                    <b>{s.title}</b>
                    <span className="faint num">{tokens(s.tokens)}</span>
                  </div>
                  <p className="faint cx-note">
                    {off(s.program) && "Программа сейчас выключена в настройках. "}
                    {s.note}
                  </p>
                  <Files files={s.files} onOpen={setOpen} />
                </section>
              ))}
            </>
          )}
        </>
      )}
      {open && data && (
        <Editor
          id={id}
          file={open}
          readers={data.sets.flatMap((s) => [...(reads(s) ? [s.title] : []), ...(s.leads?.filter(reads).map((l) => `ведущий ${l.title.replace("На", "на")}`) ?? [])])}
          onClose={() => setOpen(null)}
          onSaved={() => setRev((n) => n + 1)}
        />
      )}
    </section>
  );
}

function Files({ files, onOpen }: { files: ContextFile[]; onOpen: (f: ContextFile) => void }) {
  const [all, setAll] = useState(false);
  const demand = files.filter((f) => f.load === "demand");
  const hidden = all ? 0 : Math.max(0, demand.length - DEMAND_SHOWN);
  const cut = new Set(hidden ? demand.slice(DEMAND_SHOWN) : []);
  return (
    <>
      <ul className="cx-list">
        {files.filter((f) => !cut.has(f)).map((f) => (
          <li key={f.path} className={f.load === "off" ? "is-off" : undefined}>
            <button className="cx-file" onClick={() => onOpen(f)} disabled={!!f.locked}>
              <FileText size={14} />
              <span className="cx-main">
                <span className="mono cx-name">{f.name}</span>
                <span className="faint cx-from">
                  {f.from}
                  {f.via && ` · вставлен из ${f.via}`}
                </span>
                {(f.why || f.locked) && <span className="faint cx-from">{[f.why, f.locked].filter(Boolean).join(" ")}</span>}
              </span>
              <span className="cx-size faint num">
                {LOAD[f.load]}
                <br />
                {f.viewOnly ? `просмотр · ${size(f.bytes)}` : size(f.bytes)}
              </span>
            </button>
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <button className="btn btn-ghost btn-sm" onClick={() => setAll(true)}>
          <ChevronDown /> Ещё по требованию: {hidden}
        </button>
      )}
    </>
  );
}

interface Opened {
  text: string;
  seen: string;
  readOnly: string | null;
}

function Editor({ id, file, readers, onClose, onSaved }: { id: string; file: ContextFile; readers: string[]; onClose: () => void; onSaved: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [was, setWas] = useState<Opened | null>(null);
  const [text, setText] = useState("");
  const [error, setError] = useState<string | null>(null);
  /** Файл сменили снаружи: своя правка ещё в поле, на диске — чужая. */
  const [conflict, setConflict] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const dirty = !!was && text !== was.text;

  const load = async () => {
    setError(null);
    try {
      const f = await getOwn<Opened>(`${projectUrl(id, "context/file")}?path=${encodeURIComponent(file.path)}`);
      setWas(f);
      setText(f.text);
      setConflict(false);
      setSaved(false);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    dialog.current?.showModal();
    void load();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // Закрытие вкладки с несохранённой правкой браузер переспросит сам
  useEffect(() => {
    if (!dirty) return;
    const stay = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", stay);
    return () => window.removeEventListener("beforeunload", stay);
  }, [dirty]);

  const close = () => (dirty && !leaving ? setLeaving(true) : onClose());
  const save = async () => {
    if (!was || !dirty || busy || conflict || was.readOnly) return;
    setBusy(true);
    setError(null);
    try {
      const r = await post<{ seen: string }>(projectUrl(id, "context/file"), { path: file.path, text, seen: was.seen });
      setWas({ ...was, text, seen: r.seen });
      setSaved(true);
      setLeaving(false);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
      setConflict((e as { status?: number }).status === 409);
    } finally {
      setBusy(false);
    }
  };
  const copy = () =>
    void navigator.clipboard.writeText(text).then(
      () => announce({ tone: "plain", title: "Твой текст скопирован" }),
      () => announce({ tone: "coral", title: "Текст не скопирован", detail: "Браузер не дал доступ к буферу обмена" }),
    );

  return (
    <dialog
      ref={dialog}
      className="modal cx-edit"
      aria-label={`Правка файла ${file.name}`}
      onCancel={(e) => (e.preventDefault(), close())}
      onKeyDown={(e) => {
        if ((e.ctrlKey || e.metaKey) && e.code === "KeyS") {
          e.preventDefault();
          void save();
        }
      }}
    >
      <header className="modal-head">
        <div style={{ minWidth: 0 }}>
          <h2 className="mono cx-title">{file.name}</h2>
          <p className="faint">
            {file.from}. {readers.length ? `Действует для: ${readers.join(", ")}.` : "Сейчас его не читает ни одна программа."} Новый текст получат новые разговоры, идущие останутся с прежним.
          </p>
        </div>
        <button className="btn btn-ghost btn-icon" onClick={close} aria-label="Закрыть">
          <X />
        </button>
      </header>
      {was ? (
        <textarea className="mono cx-area" value={text} readOnly={!!was.readOnly} spellCheck={false} autoFocus aria-label="Текст файла" onChange={(e) => (setText(e.target.value), setSaved(false), setLeaving(false))} />
      ) : (
        !error && <div className="skel cx-area" />
      )}
      {was?.readOnly && <div className="kplan is-warn">{was.readOnly}</div>}
      {error && (
        <div className="kplan is-bad" role="alert">
          {error}
          <span className="pc-ask-row">
            {conflict && dirty && (
              <button className="btn btn-sm" onClick={copy}>
                <Copy /> Скопировать мой текст
              </button>
            )}
            {(conflict || !was) && (
              <button className="btn btn-ghost btn-sm" onClick={() => void load()}>
                {was ? "Показать файл с диска, моя правка пропадёт" : "Повторить"}
              </button>
            )}
          </span>
        </div>
      )}
      {leaving && dirty && (
        <div className="kplan is-warn" role="alert">
          Правка не сохранена.
          <span className="pc-ask-row">
            <button className="btn btn-sm" onClick={onClose}>Закрыть без сохранения</button>
            <button className="btn btn-ghost btn-sm" onClick={() => setLeaving(false)}>Вернуться к правке</button>
          </span>
        </div>
      )}
      <footer className="modal-foot">
        <span className="faint" role="status">{was?.readOnly ? "Только просмотр" : saved && !dirty ? "Сохранено" : dirty ? "Есть несохранённая правка" : was ? "Правок нет" : ""}</span>
        {!was?.readOnly && (
          <button className="btn btn-primary" onClick={() => void save()} disabled={!dirty || busy || conflict} data-tip="Ctrl S">
            {busy && <Loader2 className="spin" />} Сохранить
          </button>
        )}
      </footer>
    </dialog>
  );
}
