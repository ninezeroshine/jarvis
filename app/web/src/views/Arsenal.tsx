// Арсенал: скиллы, MCP-серверы, агенты и плагины — что достанется запускам, что мешает и чем реально пользуешься.
// Карточки и советы собирает ядро (core/arsenal.ts); выключатели — настройка Jarvis, чужие папки и файлы не меняются.
import { Search } from "lucide-react";
import { useState } from "react";
import { updateSettings } from "../lib/control.ts";
import { announce, useStore } from "../lib/store.ts";
import type { Arsenal, ArsenalPrefs, McpCard, SkillCard } from "../lib/types.ts";
import { ago, num, plural } from "../lib/format.ts";
import { LoadError, Reveal, Segmented, useJson, useNow } from "../ui/primitives.tsx";

type Tab = "skills" | "mcp" | "agents" | "plugins";
type Show = "all" | "dups";

const SKILL_SCOPE: Record<SkillCard["scope"], string> = { project: "проект", user: "личный", agents: "личный, общая папка", plugin: "плагин", account: "аккаунт Claude" };
const MCP_SCOPE: Record<McpCard["scope"], string> = { jarvis: "только Jarvis", user: "личный", local: "локальный", project: "проект", desktop: "Claude Desktop", builtin: "встроен в Jarvis" };

const calls = (n: number) => `${num(n)} ${plural(n, ["вызов", "вызова", "вызовов"])}`;
const thousands = (n: number) => (n < 10_000 ? num(n) : `${num(Math.round(n / 1000))} тыс.`);

/** Остальные места того же имени: число чипом, сами пути — подсказкой. */
function Also({ places }: { places: string[] }) {
  if (!places.length) return null;
  return <span className="chip" data-tip={places.join(" · ")}>ещё в {places.length} {plural(places.length, ["месте", "местах", "местах"])}</span>;
}

/** Кому достанется: программы из ядра. Пусто — никому, и это названо словами. */
function Programs({ list, none }: { list: string[]; none: string }) {
  if (!list.length) return <span className="faint">{none}</span>;
  return <>{list.map((p) => <span key={p} className="chip chip-ghost">{p}</span>)}</>;
}

function Toggle({ on, busy, label, aria, onClick }: { on: boolean; busy: boolean; label: string; aria: string; onClick: () => void }) {
  return (
    <button type="button" className={`switch-btn ${on ? "is-on" : ""}`} aria-pressed={on} aria-label={aria} aria-busy={busy} disabled={busy} onClick={onClick}>
      <span className="switch-track"><i /></span>
      <span>{label}</span>
    </button>
  );
}

export function ArsenalPage() {
  const { data, error, loading, reload } = useJson<Arsenal>("/api/arsenal");
  const prefs = useStore((s) => s.snap?.settings?.arsenal);
  const [tab, setTab] = useState<Tab>("skills");
  const [show, setShow] = useState<Show>("all");
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const now = useNow(60e3);
  const needle = q.trim().toLowerCase();
  const has = (s: string) => !needle || s.toLowerCase().includes(needle);
  const messy = (x: { also: string[] }) => show === "all" || x.also.length > 0;

  /** Имя в списке выключателей или нет: список уходит в ядро целиком, карточки перечитываются. */
  const flip = async (key: keyof ArsenalPrefs, name: string, listed: boolean, done: string) => {
    if (!prefs || busy) return;
    setBusy(`${key} ${name}`);
    const res = await updateSettings({ arsenal: { [key]: listed ? [...prefs[key], name] : prefs[key].filter((x) => x !== name) } });
    setBusy(null);
    if (!res) return;
    announce({ tone: listed && key !== "mcpAlways" ? "plain" : "lime", title: done, detail: "Работающие сессии доиграют с прежним набором, новые и продолженные возьмут этот." });
    reload();
  };

  const skills = (data?.skills ?? []).filter((s) => messy(s) && has(`${s.name} ${s.description} ${s.owner ?? ""}`));
  const mcp = (data?.mcp ?? []).filter((m) => messy(m) && has(`${m.name} ${m.owner ?? ""}`));
  const maxUses = Math.max(1, ...(data?.skills ?? []).map((s) => s.uses));
  const pool: { also: string[] }[] = (tab === "mcp" ? data?.mcp : data?.skills) ?? [];
  const nothing = needle ? "Ничего не нашлось: измени поиск." : show === "dups" ? "Дублей и конфликтов нет." : null;

  return (
    <div className="page">
      <Reveal className="page-head">
        <div>
          <h1 className="page-title">Арсенал</h1>
          <p className="page-sub">Что получат запуски и чем ты на самом деле пользуешься</p>
        </div>
        <div className="toolbar">
          <Segmented
            value={tab}
            onChange={setTab}
            ariaLabel="Раздел арсенала"
            items={[
              { value: "skills", label: "Скиллы", count: data?.skills.length },
              { value: "mcp", label: "MCP", count: data?.mcp.length },
              { value: "agents", label: "Агенты", count: data?.agents.length },
              { value: "plugins", label: "Плагины", count: data?.plugins.length },
            ]}
          />
          {(tab === "skills" || tab === "mcp") && (
            <Segmented
              value={show}
              onChange={setShow}
              ariaLabel="Что показать"
              items={[
                { value: "all", label: "Все" },
                { value: "dups", label: "Дубли и конфликты", count: data ? pool.filter((x) => x.also.length).length : undefined },
              ]}
            />
          )}
          <label className="search">
            <Search />
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Найти" aria-label="Найти в арсенале" />
          </label>
        </div>
      </Reveal>

      {error && <LoadError className="card" title="Арсенал не загрузился" error={error} onRetry={reload} stale={!!data} />}
      {loading && !data && <div className="cards" aria-busy="true">{Array.from({ length: 9 }, (_, i) => <div key={i} className="card skel" style={{ height: 130 }} />)}</div>}
      {data && (tab === "skills" || tab === "mcp") && data.advice.length > 0 && (
        <Reveal>
          <section className="card advice" aria-label="Что почистить">
            <b>Что почистить</b>
            <ul>{data.advice.map((t) => <li key={t}>{t}</li>)}</ul>
            <p className="faint">Чужие папки и файлы Jarvis не меняет: удаляешь ты. Выключатель здесь прячет скилл или сервер только от запусков Jarvis.</p>
          </section>
        </Reveal>
      )}

      {data && tab === "skills" && (
        <>
          {data.listing.length > 0 && (
            <p className="faint listing">
              Список личных скиллов, который модель читает в каждом ходе: {data.listing.map((l) => `${l.title} — ${thousands(l.chars)} из ${thousands(l.cap)} знаков${l.cut ? `, не вошло ${l.cut}` : ""}`).join("; ")}.
            </p>
          )}
          <div className="cards">
            {skills.map((s, i) => {
              const id = `skillsOff ${s.name}`;
              return (
                <Reveal key={s.name} i={i}>
                  <article className="card skcard">
                    <div className="skcard-head">
                      <span className="skcard-name clip" data-tip={s.place}>{s.name}</span>
                      <span className="chip">{SKILL_SCOPE[s.scope]}{s.owner ? ` · ${s.owner}` : ""}</span>
                    </div>
                    <p className="muted skcard-text">{s.description || "Без описания"}</p>
                    <div className="chips-row">
                      {s.keptIn.length > 0 && (
                        <span className="faint" data-tip="Выключатель гасит личный скилл. Свою копию проекта под тем же именем он не трогает">
                          выключен, но в {s.keptIn.length === 1 ? "проекте" : "проектах"} {s.keptIn.join(", ")} есть своя копия, её получат:
                        </span>
                      )}
                      <Programs list={s.programs} none={s.state === "off" ? "выключен" : s.auto ? "ни одна программа не получит" : "зовёт только человек"} />
                      {s.differs && <span className="chip chip-amber">разное содержание</span>}
                      <Also places={s.also} />
                    </div>
                    {show === "dups" && <ul className="places faint">{[s.place, ...s.also].map((p) => <li key={p}>{p}</li>)}</ul>}
                    <div className="skcard-foot">
                      <span className="uses" data-tip={s.uses ? calls(s.uses) : "Не вызывался"}>
                        <span style={{ width: `${(s.uses / maxUses) * 100}%` }} />
                      </span>
                      <span className="faint num">{s.uses ? `${num(s.uses)} · ${ago(s.lastUsedAt, now)}` : "не вызывался"}</span>
                      {s.offBy === "claude" ? (
                        <span className="faint">выключен в Claude Code</span>
                      ) : (
                        prefs && s.scope !== "project" && (
                          <Toggle on={s.state !== "off"} busy={busy === id} label={s.state === "off" ? "выключен" : "включён"} aria={`Скилл ${s.name} у запусков`} onClick={() => void flip("skillsOff", s.name, s.state !== "off", s.state === "off" ? `${s.name} — включён` : `${s.name} — выключен`)} />
                        )
                      )}
                    </div>
                  </article>
                </Reveal>
              );
            })}
            {skills.length === 0 && <div className="card empty span-all">{nothing ?? "Скиллов нет. Положи папку со SKILL.md в ~/.claude/skills — она появится здесь через несколько минут."}</div>}
          </div>
        </>
      )}

      {data && tab === "mcp" && (
        <Reveal>
          <section className="card">
            {mcp.length > 0 ? (
              <ul className="alist">
                {mcp.map((m) => (
                  <li key={m.name} className="arow arow-wrap">
                    <span className="arow-name">{m.name}</span>
                    <span className="chip chip-ghost">{m.transport}</span>
                    <span className="chip">{MCP_SCOPE[m.scope]}{m.owner ? ` · ${m.owner}` : ""}</span>
                    <Also places={m.also} />
                    {m.state === "dead" && <span className="chip chip-amber">нет файла запуска</span>}
                    <span className="faint">{m.state === "on" ? (m.programs.length ? `примут: ${m.programs.join(", ")}` : m.scope === "desktop" ? "запускам не достаётся" : "не поддерживается ни одной включённой программой") : ""}</span>
                    {prefs && m.scope !== "desktop" && (
                      <span className="arow-end arow-ctl">
                        {m.always !== null && m.state === "on" && (
                          <Toggle on={m.always} busy={busy === `mcpAlways ${m.name}`} label={m.always ? "каждому" : "по делу"} aria={`Сервер ${m.name} каждому исполнителю с правками`} onClick={() => void flip("mcpAlways", m.name, !m.always, m.always ? `${m.name} — по делу` : `${m.name} — каждому исполнителю с правками`)} />
                        )}
                        <Toggle on={m.state !== "off"} busy={busy === `mcpOff ${m.name}`} label={m.state === "off" ? "выключен" : "включён"} aria={`Сервер ${m.name} у запусков`} onClick={() => void flip("mcpOff", m.name, m.state !== "off", m.state === "off" ? `${m.name} — включён` : `${m.name} — выключен`)} />
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="empty">{nothing ?? "Серверов MCP нет. Добавь их в ~/.claude.json или, только для Jarvis, в ~/.jarvis/mcp.json."}</div>
            )}
            <p className="faint note">«По делу» — сервер получает исполнитель, чей проект или задача его называет. Почему сервер не дан, написано в шапке запуска.</p>
          </section>
        </Reveal>
      )}

      {data && tab === "agents" && (
        <div className="cards">
          {data.agents.filter((a) => has(`${a.name} ${a.description}`)).map((a, i) => (
            <Reveal key={a.name} i={i}>
              <article className="card skcard">
                <div className="skcard-head">
                  <span className="skcard-name">{a.name}</span>
                  {a.model && <span className="chip">{a.model}</span>}
                </div>
                <p className="muted skcard-text">{a.description}</p>
              </article>
            </Reveal>
          ))}
          {!data.agents.length && <div className="card empty span-all">Своих субагентов нет: они лежат в ~/.claude/agents.</div>}
        </div>
      )}

      {data && tab === "plugins" && (
        <Reveal>
          <section className="card">
            <ul className="alist">
              {data.plugins.filter((p) => has(p.id)).map((p) => (
                <li key={p.id} className="arow">
                  <span className={`dot ${p.enabled ? "dot-lime" : ""}`} />
                  <span className="arow-name">{p.name}</span>
                  <span className="faint">{p.marketplace}</span>
                  {p.version && <span className="chip chip-ghost">v{p.version}</span>}
                  <span className="chip">{p.enabled ? "включён" : "выключен"}{p.project ? ` · ${p.project}` : ""}</span>
                  <span className="faint num arow-end">{p.uses ? calls(p.uses) : "не вызывался"}</span>
                </li>
              ))}
            </ul>
            {!data.plugins.length && <div className="empty">Плагинов Claude Code нет.</div>}
          </section>
        </Reveal>
      )}
    </div>
  );
}
