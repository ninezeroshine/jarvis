// Ключи API владельца. Значение вводится здесь один раз и дальше не показывается: только заменить.
// Выдача проекту — строка в его .env, её пишет ядро. Джарвис видит имена и выдачи, значения — никогда.
import { CalendarClock, CircleAlert, Hourglass, KeyRound, Pencil, Plus, ShieldAlert, Trash2 } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type SubmitEvent, type ReactNode } from "react";
import { post } from "../lib/control.ts";
import { announce, useStore } from "../lib/store.ts";
import type { GrantPlan, GrantStatus, KeyView, KeysPayload, LineResult } from "../lib/types.ts";
import { parseIso } from "../lib/days.ts";
import { plural } from "../lib/format.ts";
import { LoadError, Reveal } from "../ui/primitives.tsx";
import { ExpiryField } from "../ui/ExpiryField.tsx";

const STATUS: Record<GrantStatus, { label: string; tone: string; tip: string }> = {
  ok: { label: "на месте", tone: "chip-lime", tip: "В файле то же значение, что в хранилище" },
  old: { label: "старое значение", tone: "chip-amber", tip: "В файле прежнее значение этого ключа: его заменили без обновления проекта. Выдай заново или отзови" },
  unreadable: { label: "файл не в UTF-8", tone: "chip-coral", tip: "Файл в другой кодировке — Jarvis его не трогает. Пересохрани в UTF-8" },
  changed: { label: "изменён вручную", tone: "chip-amber", tip: "В файле другое значение: его правили руками или ключ заменён без обновления проекта" },
  missing: { label: "строка пропала", tone: "chip-amber", tip: "Файл на месте, а строки с этой переменной нет" },
  "no-file": { label: "файла нет", tone: "chip-amber", tip: "Файл выдачи удалён" },
  exposed: { label: "не закрыт от git", tone: "chip-coral", tip: "Файл больше не игнорируется git или уже в нём — ключ может уехать в репозиторий" },
  unknown: { label: "неизвестно", tone: "chip-ghost", tip: "Хранилище не открыто — сравнить не с чем" },
};

const day = (t: number) => new Date(t).toLocaleDateString("ru-RU", { day: "numeric", month: "short", year: "numeric" });

/** Дата ГГГГ-ММ-ДД, настоящий день календаря. Пусто — без срока. Окончательно проверяет ядро. */
const dayProblem = (s: string): string | null => (!s.trim() || parseIso(s) ? null : "Дата — в формате ГГГГ-ММ-ДД, например 2027-03-31");

/** Срок словом и иконкой, не только цветом: «без срока», «осталось N дней», «истекает скоро», «истёк». */
function ExpiryChip({ k }: { k: KeyView }) {
  const n = k.daysLeft;
  if (n === null) return <span className="chip chip-ghost kexp">без срока</span>;
  const tip = `Срок до ${k.expiresAt}`;
  if (n < 0)
    return (
      <span className="chip chip-coral kexp" data-tip={tip}>
        <CircleAlert /> истёк {-n} {plural(-n, ["день", "дня", "дней"])} назад
      </span>
    );
  if (n <= 14)
    return (
      <span className="chip chip-amber kexp" data-tip={tip}>
        <Hourglass /> истекает скоро: {n === 0 ? "сегодня" : `через ${n} ${plural(n, ["день", "дня", "дней"])}`}
      </span>
    );
  return (
    <span className="chip kexp" data-tip={tip}>
      <CalendarClock /> осталось {n} {plural(n, ["день", "дня", "дней"])}
    </span>
  );
}

/**
 * Поле значения ключа. Браузер не должен предлагать сохранить его как пароль, поэтому это текстовое поле
 * со скрытием символов через CSS; где -webkit-text-security не поддерживается — обычное поле пароля.
 */
const MASK_CSS = typeof CSS !== "undefined" && CSS.supports("-webkit-text-security", "disc");
function SecretInput({ value, onChange, autoFocus }: { value: string; onChange: (v: string) => void; autoFocus?: boolean }) {
  return (
    <input
      className={`kinput mono ${MASK_CSS ? "ksecret" : ""}`}
      type={MASK_CSS ? "text" : "password"}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      required
      autoFocus={autoFocus}
      autoComplete="off"
      autoCorrect="off"
      autoCapitalize="off"
      spellCheck={false}
      data-1p-ignore=""
      data-lpignore="true"
      data-bwignore=""
    />
  );
}

const msg = (e: unknown) => (e as Error).message;
const resultsText = (r: LineResult[]) => r.map((x) => `${x.project} (${x.file}): ${x.result}`).join("; ");

/** Издалека: ядро ключей не отдаёт, и страница говорит, где их искать. */
export function KeysAtHome() {
  return (
    <div className="page">
      <Reveal className="page-head">
        <div>
          <h1 className="page-title">Ключи</h1>
        </div>
      </Reveal>
      <div className="card empty">
        <b>Ключи открываются только дома</b>
        Издалека их нельзя ни посмотреть, ни добавить, ни выдать проекту. Открой Jarvis на домашнем компьютере.
      </div>
    </div>
  );
}

export function KeysPage() {
  const rev = useStore((s) => s.keysRev);
  const [data, setData] = useState<KeysPayload | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [adding, setAdding] = useState(false);

  const reload = useCallback(async () => {
    try {
      const r = await fetch("/api/keys", { headers: { "x-jarvis": "1" } });
      const j = await r.json();
      if (!r.ok) throw new Error(j.error ?? `ошибка ${r.status}`);
      setData(j as KeysPayload);
      setError(null);
    } catch (e) {
      setError(msg(e));
    }
  }, []);
  useEffect(() => void reload(), [rev, reload]);
  // Хранилище открывается (DPAPI) — ядро пришлёт keys, но на случай обрыва спросим ещё раз
  useEffect(() => {
    if (data?.state !== "loading") return;
    const t = setTimeout(() => void reload(), 1500);
    return () => clearTimeout(t);
  }, [data, reload]);

  const locked = data?.state === "locked";
  const reopen = async () => {
    try {
      const r = await post<{ state: string }>("/api/keys/reopen", {});
      announce(r.state === "ready" ? { tone: "lime", title: "Хранилище открылось" } : { tone: "coral", title: "Хранилище снова не открылось", detail: "Восстанови ключи из резервной копии" });
      void reload();
    } catch (e) {
      announce({ tone: "coral", title: "Не удалось повторить", detail: msg(e) });
    }
  };
  return (
    <div className="page">
      <Reveal className="page-head">
        <div>
          <h1 className="page-title">Ключи</h1>
          <p className="page-sub">Ключ вводишь один раз. Джарвис выдаёт его проектам строкой в .env, а само значение не видит.</p>
        </div>
        {data && !locked && (
          <div className="toolbar">
            <button type="button" className="btn btn-primary" onClick={() => setAdding((v) => !v)} aria-expanded={adding}>
              <Plus /> Добавить ключ
            </button>
          </div>
        )}
      </Reveal>

      {error && <LoadError className="card" title="Ключи не загрузились" error={error} onRetry={() => void reload()} stale={!!data} />}
      {(!data && !error) || data?.state === "loading" ? (
        <div className="keys-list">{Array.from({ length: 3 }, (_, i) => <div key={i} className="card skel" style={{ height: 120 }} />)}</div>
      ) : null}

      {locked && (
        <Reveal>
          <section className="card keys-locked">
            <div className="keys-locked-head">
              <ShieldAlert />
              <b>Хранилище не открывается</b>
            </div>
            <p className="muted">{data.lockReason}</p>
            {data.keys.length > 0 && <p className="faint">В файле есть ключи: {data.keys.map((k) => k.name).join(", ")}.</p>}
            <div className="keys-actions">
              <button type="button" className="btn btn-sm" onClick={() => void reopen()}>Повторить</button>
            </div>
            <ImportForm onDone={reload} />
          </section>
        </Reveal>
      )}

      {data && !locked && data.state !== "loading" && (
        <>
          {adding && <AddForm onDone={() => (setAdding(false), void reload())} onCancel={() => setAdding(false)} />}
          {data.keys.length === 0 && !adding && (
            <Reveal>
              <div className="card empty">
                <b>Ключей пока нет</b>
                Добавь первый ключ — дальше просто скажи Джарвису «дай доступ проекту X».
              </div>
              {/* Новая машина или переустановка системы: ключей здесь ещё нет, а копия под паролем есть */}
              <section className="card keys-backup">
                <h2 className="card-title">Восстановить из копии</h2>
                <p className="muted">Ключи с другого компьютера или из системы до переустановки вернёт файл резервной копии и её пароль.</p>
                <ImportForm onDone={reload} />
              </section>
            </Reveal>
          )}
          <div className="keys-list">
            {data.keys.map((k, i) => (
              <Reveal key={k.id} i={i}>
                <KeyCard k={k} onChange={reload} />
              </Reveal>
            ))}
          </div>
          {data.keys.length > 0 && <BackupCard />}
        </>
      )}
    </div>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="kfield">
      <span className="kfield-label">{label}</span>
      {children}
      {hint && <span className="faint kfield-hint">{hint}</span>}
    </label>
  );
}

/** Поле срока: группа, а не label — внутри календарь, поле дней и кнопка «убрать». */
function ExpiryGroup({ label, hint, value, onChange, onError, autoFocus }: { label: string; hint?: string; value: string; onChange: (v: string) => void; onError: (e: string | null) => void; autoFocus?: boolean }) {
  return (
    <div className="kfield kfield-wide" role="group" aria-label={label}>
      <span className="kfield-label">{label}</span>
      <ExpiryField value={value} onChange={onChange} onError={onError} autoFocus={autoFocus} />
      {hint && <span className="faint kfield-hint">{hint}</span>}
    </div>
  );
}

function AddForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [name, setName] = useState("");
  const [service, setService] = useState("");
  const [label, setLabel] = useState("");
  const [value, setValue] = useState("");
  const [expires, setExpires] = useState("");
  const [expErr, setExpErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    const bad = expErr ?? dayProblem(expires);
    if (bad) return setErr(bad);
    setBusy(true);
    setErr(null);
    try {
      await post("/api/keys",{ name: name.trim(), service, label, value, expiresAt: expires.trim() || null });
      setValue("");
      announce({ tone: "lime", title: "Ключ добавлен", detail: name.trim() });
      onDone();
    } catch (e2) {
      setErr(msg(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Reveal>
      <form className="card keys-form" onSubmit={submit}>
        <div className="keys-grid">
          <Field label="Имя переменной" hint="Под этим именем ключ ляжет в .env">
            <input className="kinput mono" value={name} onChange={(e) => setName(e.target.value.toUpperCase())} placeholder="SERVICE_API_KEY" required autoFocus spellCheck={false} />
          </Field>
          <Field label="Сервис">
            <input className="kinput" value={service} onChange={(e) => setService(e.target.value)} placeholder="Название сервиса" />
          </Field>
          <Field label="Метка" hint="Чтобы отличать ключи одного сервиса">
            <input className="kinput" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="личный, для тестов…" />
          </Field>
          <Field label="Значение" hint="Посмотреть его потом нельзя — только заменить. От 12 символов, без $">
            <SecretInput value={value} onChange={setValue} />
          </Field>
          <ExpiryGroup label="Действует до" hint="Дата или число дней. Пусто — без срока" value={expires} onChange={setExpires} onError={setExpErr} />
        </div>
        {err && <p className="keys-err">{err}</p>}
        <div className="keys-actions">
          <button type="submit" className="btn btn-primary" disabled={busy || !name.trim() || !value || !!expErr}>{busy ? "Сохраняю…" : "Сохранить"}</button>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>Отмена</button>
        </div>
      </form>
    </Reveal>
  );
}

type Mode = "none" | "grant" | "replace" | "edit" | "delete";

function KeyCard({ k, onChange }: { k: KeyView; onChange: () => void }) {
  const [mode, setMode] = useState<Mode>("none");
  const toggle = (m: Mode) => setMode((cur) => (cur === m ? "none" : m));
  const revoke = async (projectId: string, file: string, project: string) => {
    try {
      const r = await post<{ results: LineResult[] }>("/api/keys/grants/revoke", { keyId: k.id, projectId, file });
      announce({ tone: "lime", title: `Ключ ${k.name} отозван у ${project}`, detail: resultsText(r.results) });
      onChange();
    } catch (e) {
      announce({ tone: "coral", title: "Не удалось отозвать", detail: msg(e) });
    }
  };
  return (
    <article className="card kcard">
      <div className="kcard-head">
        <KeyRound className="kcard-icon" />
        <span className="kcard-name mono clip">{k.name}</span>
        {k.service && <span className="chip">{k.service}</span>}
        {k.label && <span className="chip chip-ghost">{k.label}</span>}
        <ExpiryChip k={k} />
        <span className="faint kcard-meta num">
          {k.tail ? <span className="mono" data-tip="Последние 4 символа значения">••••{k.tail} · </span> : null}
          {k.updatedAt > k.createdAt ? `заменён ${day(k.updatedAt)}` : `добавлен ${day(k.createdAt)}`}
        </span>
      </div>

      {k.grants.length > 0 ? (
        <ul className="kgrants">
          {k.grants.map((g) => (
            <li key={`${g.projectId}-${g.file}-${g.varName}`} className="kgrant">
              <span className="kgrant-project clip">{g.project}</span>
              <span className="faint mono clip">{g.file} · {g.varName}</span>
              <span className={`chip ${STATUS[g.status].tone}`} data-tip={g.problem ?? STATUS[g.status].tip}>{STATUS[g.status].label}</span>
              <button type="button" className="btn btn-ghost btn-sm kgrant-end" onClick={() => void revoke(g.projectId, g.file, g.project)} data-tip="Убрать строку из файла проекта. Строку, изменённую вручную, Jarvis не тронет.">
                Отозвать
              </button>
            </li>
          ))}
        </ul>
      ) : (
        <p className="faint kcard-none">Никому не выдан</p>
      )}

      <div className="keys-actions">
        <button type="button" className={`btn btn-sm kedit ${mode === "edit" ? "is-on" : ""}`} onClick={() => toggle("edit")} aria-expanded={mode === "edit"}>
          <Pencil /> Изменить
        </button>
        <button type="button" className={`btn btn-sm ${mode === "grant" ? "" : "btn-ghost"}`} onClick={() => toggle("grant")} aria-expanded={mode === "grant"}>Выдать проекту</button>
        <button type="button" className={`btn btn-sm ${mode === "replace" ? "" : "btn-ghost"}`} onClick={() => toggle("replace")} aria-expanded={mode === "replace"}>Заменить значение</button>
        <button type="button" className={`btn btn-sm ${mode === "delete" ? "" : "btn-ghost"} kdanger`} onClick={() => toggle("delete")} aria-expanded={mode === "delete"}>
          <Trash2 /> Удалить
        </button>
      </div>
      {mode === "grant" && <GrantForm k={k} onDone={() => (setMode("none"), onChange())} />}
      {mode === "replace" && <ReplaceForm k={k} onDone={() => (setMode("none"), onChange())} />}
      {mode === "edit" && <EditForm k={k} onDone={() => (setMode("none"), onChange())} onReplace={() => setMode("replace")} />}
      {mode === "delete" && <DeleteConfirm k={k} onDone={onChange} onCancel={() => setMode("none")} />}
    </article>
  );
}

function GrantForm({ k, onDone }: { k: KeyView; onDone: () => void }) {
  const projects = useStore((s) => s.snap?.projects);
  const docs = useMemo(() => (projects ?? []).filter((p) => p.kind === "documents" && p.path && p.status !== "archived").sort((a, b) => a.name.localeCompare(b.name)), [projects]);
  const [name, setName] = useState("");
  const [file, setFile] = useState("");
  const [varName, setVarName] = useState("");
  const [plan, setPlan] = useState<GrantPlan | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const project = docs.find((p) => p.name.toLowerCase() === name.trim().toLowerCase());
  const body = () => ({ keyId: k.id, projectId: project?.id, file: file.trim() || undefined, varName: varName.trim() || undefined });

  const check = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!project) return setErr("Такого проекта в папке проектов нет — выбери из списка");
    setBusy(true);
    setErr(null);
    try {
      setPlan((await post<{ plan: GrantPlan }>("/api/keys/grants", { ...body(), preview: true })).plan);
    } catch (e2) {
      setErr(msg(e2));
      setPlan(null);
    } finally {
      setBusy(false);
    }
  };
  const grant = async () => {
    if (!plan) return;
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ result: string }>("/api/keys/grants", { ...body(), file: plan.file, varName: plan.varName, replaceForeign: plan.existing !== "none" });
      announce({ tone: "lime", title: `Ключ ${k.name} выдан проекту ${plan.project}`, detail: `${plan.file}, ${plan.varName}: ${r.result}` });
      onDone();
    } catch (e2) {
      setErr(msg(e2));
    } finally {
      setBusy(false);
    }
  };

  return (
    <form className="kpanel" onSubmit={check}>
      <div className="keys-grid">
        <Field label="Проект">
          <input className="kinput" list={`kp-${k.id}`} value={name} onChange={(e) => (setName(e.target.value), setPlan(null))} placeholder="Имя папки проекта" autoFocus />
          <datalist id={`kp-${k.id}`}>{docs.map((p) => <option key={p.id} value={p.name} />)}</datalist>
        </Field>
        <Field label="Файл" hint="По умолчанию .env.local, если он есть, иначе .env">
          <input className="kinput mono" value={file} onChange={(e) => (setFile(e.target.value), setPlan(null))} placeholder=".env.local" spellCheck={false} />
        </Field>
        <Field label="Переменная">
          <input className="kinput mono" value={varName} onChange={(e) => (setVarName(e.target.value.toUpperCase()), setPlan(null))} placeholder={k.name} spellCheck={false} />
        </Field>
      </div>
      {plan && (
        <div className={`kplan ${plan.problem ? "is-bad" : plan.existing === "foreign" || plan.existing === "jarvis" ? "is-warn" : ""}`}>
          <p>
            Запишу <span className="mono">{plan.varName}</span> в <span className="mono">{plan.file}</span> проекта {plan.project}.
          </p>
          {plan.existing === "foreign" && <p>Заменю существующую переменную {plan.varName} — она записана не Jarvis.</p>}
          {plan.existing === "jarvis" && <p>Заменю переменную {plan.varName} — сейчас там ключ {plan.replacesKey ?? "из Jarvis"}.</p>}
          {plan.existing === "same" && <p>Это значение уже на месте — только запишу выдачу в учёт.</p>}
          {plan.problem && <p>Не выдам: {plan.problem}</p>}
        </div>
      )}
      {err && <p className="keys-err">{err}</p>}
      <div className="keys-actions">
        {!plan || plan.problem ? (
          <button type="submit" className="btn btn-sm" disabled={busy || !name.trim()}>{busy ? "Проверяю…" : "Проверить"}</button>
        ) : (
          <button type="button" className="btn btn-sm btn-primary" disabled={busy} onClick={() => void grant()}>
            {busy ? "Пишу…" : plan.existing === "foreign" || plan.existing === "jarvis" ? "Заменить и выдать" : "Выдать"}
          </button>
        )}
      </div>
    </form>
  );
}

function ReplaceForm({ k, onDone }: { k: KeyView; onDone: () => void }) {
  const [value, setValue] = useState("");
  // Старый срок относился к старому значению: форма начинает с пустого, владелец ставит новый
  const [expires, setExpires] = useState("");
  const [expErr, setExpErr] = useState<string | null>(null);
  const [all, setAll] = useState(k.grants.length > 0);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    const bad = expErr ?? dayProblem(expires);
    if (bad) return setErr(bad);
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ results: LineResult[] }>(`/api/keys/${k.id}/value`, { value, updateGrants: all, expiresAt: expires.trim() || null });
      setValue("");
      announce({ tone: "lime", title: `Значение ${k.name} заменено`, detail: r.results.length ? resultsText(r.results) : "Проекты не трогал" });
      onDone();
    } catch (e2) {
      setErr(msg(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="kpanel" onSubmit={submit}>
      <div className="keys-grid">
        <Field label="Новое значение">
          <SecretInput value={value} onChange={setValue} autoFocus />
        </Field>
        <ExpiryGroup
          label="Новое значение действует до"
          hint={k.expiresAt ? `Прежний срок ${k.expiresAt} был у старого значения. Пусто — без срока` : "Дата или число дней. Пусто — без срока"}
          value={expires}
          onChange={setExpires}
          onError={setExpErr}
        />
      </div>
      {k.grants.length > 0 && (
        <label className="kcheck">
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          Обновить во всех проектах ({k.grants.length}). Строки, изменённые вручную, не трону.
        </label>
      )}
      {err && <p className="keys-err">{err}</p>}
      <div className="keys-actions">
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !value || !!expErr}>{busy ? "Заменяю…" : "Заменить"}</button>
      </div>
    </form>
  );
}

/**
 * «Изменить» без повторного ввода значения: маршрут метаданных /meta, значение через него не проходит.
 * Маршрут ядра пока правит только срок; имя, сервис и метку меняет замена через удаление и добавление.
 */
function EditForm({ k, onDone, onReplace }: { k: KeyView; onDone: () => void; onReplace: () => void }) {
  const [name, setName] = useState(k.name);
  const [service, setService] = useState(k.service);
  const [label, setLabel] = useState(k.label);
  const [expires, setExpires] = useState(k.expiresAt ?? "");
  const [expErr, setExpErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const changed = name.trim() !== k.name || service.trim() !== k.service || label.trim() !== k.label || expires !== (k.expiresAt ?? "");
  const save = async (e: SubmitEvent) => {
    e.preventDefault();
    const bad = expErr ?? dayProblem(expires);
    if (bad) return setErr(bad);
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ name: string; expiresAt: string | null }>(`/api/keys/${k.id}/meta`, { name: name.trim(), service, label, expiresAt: expires.trim() || null });
      const renamed = r.name !== k.name;
      announce({
        tone: "lime",
        title: `Ключ ${r.name} сохранён`,
        detail: [renamed ? `Переименован из ${k.name}; в .env уже выданных проектов имя переменной прежнее` : "", r.expiresAt ? `срок до ${r.expiresAt}` : "без срока"].filter(Boolean).join(" · "),
      });
      onDone();
    } catch (e2) {
      setErr(msg(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="kpanel" onSubmit={save}>
      <div className="keys-grid">
        <Field label="Имя" hint={k.grants.length ? "В .env уже выданных проектов имя переменной не изменится" : "Под этим именем ключ ляжет в .env"}>
          <input className="kinput mono" value={name} onChange={(e) => setName(e.target.value.toUpperCase())} required autoFocus spellCheck={false} />
        </Field>
        <Field label="Сервис">
          <input className="kinput" value={service} onChange={(e) => setService(e.target.value)} placeholder="Название сервиса" />
        </Field>
        <Field label="Метка">
          <input className="kinput" value={label} onChange={(e) => setLabel(e.target.value)} placeholder="личный, для тестов…" />
        </Field>
        <ExpiryGroup label="Действует до" hint="Дата или число дней. Пусто — без срока" value={expires} onChange={setExpires} onError={setExpErr} />
      </div>
      {err && <p className="keys-err">{err}</p>}
      <div className="keys-actions">
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !!expErr || !name.trim() || !changed}>{busy ? "Сохраняю…" : "Сохранить"}</button>
        <button type="button" className="btn btn-sm" onClick={onReplace} data-tip="Новое значение ключа — отдельным действием, его нужно ввести заново">
          Заменить значение…
        </button>
        <span className="faint kedit-note">Значение здесь не меняется</span>
      </div>
    </form>
  );
}

function DeleteConfirm({ k, onDone, onCancel }: { k: KeyView; onDone: () => void; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const del = async () => {
    setBusy(true);
    try {
      const r = await post<{ results: LineResult[]; reminder: string }>(`/api/keys/${k.id}/delete`, {});
      announce({ tone: "amber", title: `Ключ ${k.name} удалён`, detail: `${r.results.length ? `${resultsText(r.results)}. ` : ""}${r.reminder}` });
      onDone();
    } catch (e) {
      announce({ tone: "coral", title: "Не удалось удалить", detail: msg(e) });
      setBusy(false);
    }
  };
  return (
    <div className="kpanel kplan is-bad">
      <p>
        <b>Удалить {k.name} из хранилища?</b> Вернуть значение будет нельзя, только ввести заново.
      </p>
      {k.grants.length > 0 ? (
        <p>Строки уберу из проектов: {k.grants.map((g) => `${g.project} (${g.file})`).join(", ")}. Изменённые вручную не трону.</p>
      ) : (
        <p>Проектам ключ не выдан.</p>
      )}
      <p>Сам ключ у сервиса{k.service ? ` ${k.service}` : ""} продолжит действовать — отзови его в кабинете сервиса.</p>
      <div className="keys-actions">
        <button type="button" className="btn btn-sm kdanger-solid" disabled={busy} onClick={() => void del()}>{busy ? "Удаляю…" : "Удалить ключ"}</button>
        <button type="button" className="btn btn-sm btn-ghost" onClick={onCancel}>Отмена</button>
      </div>
    </div>
  );
}

function BackupCard() {
  const [pw, setPw] = useState("");
  const [pw2, setPw2] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [saved, setSaved] = useState<string | null>(null);
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (pw !== pw2) return setErr("Пароли не совпадают");
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ path: string }>("/api/keys/export", { password: pw });
      setSaved(r.path);
      setPw("");
      setPw2("");
      announce({ tone: "lime", title: "Резервная копия сохранена", detail: r.path });
    } catch (e2) {
      setErr(msg(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Reveal>
      <section className="card keys-backup">
        <h2 className="card-title">Резервная копия</h2>
        <p className="muted">Хранилище привязано к этой учётной записи Windows. После переустановки системы ключи вернёт только копия под паролем.</p>
        <form className="keys-grid" onSubmit={submit}>
          <Field label="Пароль копии" hint="От 12 символов. Без него копия бесполезна">
            <input className="kinput" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="new-password" />
          </Field>
          <Field label="Ещё раз">
            <input className="kinput" type="password" value={pw2} onChange={(e) => setPw2(e.target.value)} autoComplete="new-password" />
          </Field>
          <div className="keys-actions kfield-end">
            <button type="submit" className="btn btn-sm" disabled={busy || pw.length < 12}>{busy ? "Шифрую…" : "Сохранить копию в «Загрузки»"}</button>
          </div>
        </form>
        {err && <p className="keys-err">{err}</p>}
        {saved && <p className="faint">Сохранено: <span className="mono">{saved}</span></p>}
        <details className="keys-restore">
          <summary>Восстановить из копии</summary>
          <ImportForm onDone={() => undefined} />
        </details>
      </section>
    </Reveal>
  );
}

function ImportForm({ onDone }: { onDone: () => void }) {
  const [blob, setBlob] = useState<string | null>(null);
  const [fileName, setFileName] = useState("");
  const [pw, setPw] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const pick = async (f: File | undefined) => {
    setErr(null);
    if (!f) return setBlob(null);
    if (f.size > 900 * 1024) return setErr("Файл копии слишком большой — это точно копия ключей Jarvis?");
    setFileName(f.name);
    setBlob(await f.text());
  };
  const submit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (!blob) return setErr("Выбери файл копии");
    setBusy(true);
    setErr(null);
    try {
      const r = await post<{ added: number; skipped: number }>("/api/keys/import", { blob, password: pw });
      setPw("");
      announce({ tone: "lime", title: "Ключи восстановлены", detail: `Добавлено: ${r.added}${r.skipped ? `, пропущено (уже есть или битые): ${r.skipped}` : ""}` });
      onDone();
    } catch (e2) {
      setErr(msg(e2));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form className="keys-grid kimport" onSubmit={submit}>
      <Field label="Файл копии" hint={fileName || "jarvis-keys-….json"}>
        <input className="kinput" type="file" accept=".json,application/json" onChange={(e) => void pick(e.target.files?.[0])} />
      </Field>
      <Field label="Пароль копии">
        <input className="kinput" type="password" value={pw} onChange={(e) => setPw(e.target.value)} autoComplete="off" />
      </Field>
      <div className="keys-actions kfield-end">
        <button type="submit" className="btn btn-sm btn-primary" disabled={busy || !blob || !pw}>{busy ? "Восстанавливаю…" : "Восстановить"}</button>
      </div>
      {err && <p className="keys-err span-all">{err}</p>}
    </form>
  );
}
