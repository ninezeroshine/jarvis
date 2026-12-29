// Настройки (#/settings/<раздел>): слева разделы, справа открытый; строки — из реестра (ui/settings/registry.tsx).
// Поиск сверху находит саму настройку: её можно изменить прямо в найденном.
import { ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useModels } from "../lib/control.ts";
import { href, useRoute } from "../lib/router.ts";
import { matches } from "../lib/settings.ts";
import { useStore } from "../lib/store.ts";
import { plural } from "../lib/format.ts";
import { PHONE } from "../lib/phone.ts";
import { LoadError, Reveal, useMedia } from "../ui/primitives.tsx";
import { useNames } from "../ui/settings/names.ts";
import { SECTIONS, allSettings, saver, useJarvisSettings, type Section, type SettingsCtx } from "../ui/settings/registry.tsx";
import { SettingRow } from "../ui/settings/SettingRow.tsx";
import type { Settings } from "../lib/types.ts";

const LIST: readonly Section[] = SECTIONS;

export function SettingsPage({ section }: { section?: string }) {
  const { settings: s, setLocal, error, retry } = useJarvisSettings();
  return (
    <div className="page set-page">
      <Reveal className="page-head">
        <div>
          <h1 className="page-title">Настройки</h1>
          <p className="page-sub">Меняются сразу, кнопки «Сохранить» нет.</p>
        </div>
      </Reveal>
      {s ? <Body s={s} section={section} onSaved={setLocal} /> : error ? <LoadError title="Настройки не загрузились" error={error} onRetry={retry} /> : <Skeleton />}
    </div>
  );
}

function Skeleton() {
  return (
    <div className="set-grid" role="status" aria-label="Загружаю настройки">
      <div className="skel" style={{ height: 320 }} />
      <div className="skel" style={{ height: 420 }} />
    </div>
  );
}

function Body({ s, section, onSaved }: { s: Settings; section?: string; onSaved: (s: Settings) => void }) {
  const models = useModels();
  const roles = useStore((st) => st.snap?.roles);
  const behind = useStore((st) => st.snap?.updates?.items.some((i) => i.behind)) ?? false;
  const names = useNames(s);
  const [q, setQ] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const nav = useRef<HTMLElement>(null);
  const route = useRoute();
  const defs = useMemo(() => allSettings(s, roles, names), [s, roles, names]);
  const c: SettingsCtx = { s, models, save: saver(onSaved), onSaved };
  const open = LIST.find((x) => x.id === section) ?? LIST[0]!;

  // Раздел открывается с начала, и поиск уступает ему место: человек выбрал, куда идти. Маршрут новый и тогда, когда
  // раздел тот же (lib/router.ts): по ссылке из найденного открывается сам раздел
  useEffect(() => {
    setQ("");
    window.scrollTo({ top: 0 });
    // На узком экране разделы стоят в ряд с прокруткой: открытый не должен остаться за краем
    const on = nav.current?.querySelector<HTMLElement>("[aria-current]");
    if (on) nav.current!.scrollLeft = on.offsetLeft - nav.current!.clientWidth / 2 + on.clientWidth / 2;
  }, [route]);

  const looking = q.trim().length > 0;
  // На телефоне разделы и открытый раздел — два экрана: ряд с прокруткой вбок прятал половину разделов
  const phone = useMedia(PHONE);
  const list = phone && !section && !looking;
  const found = looking
    ? defs.filter((d) => {
        const sec = LIST.find((x) => x.id === d.section)!;
        return (!d.available || d.available(c)) && matches(q, [typeof d.label === "function" ? d.label(c) : d.label, d.about, d.words, sec.title, sec.words]);
      })
    : [];
  const groups = LIST.map((sec) => ({ sec, rows: found.filter((d) => d.section === sec.id) })).filter((g) => g.rows.length);

  return (
    <>
      <label className="search set-search">
        <Search size={15} />
        <input ref={input} type="search" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === "Escape" && setQ("")} placeholder="Найти настройку: лимит, папки, обход…" aria-label="Найти настройку" />
        {looking && (
          <button
            type="button"
            className="btn-icon"
            aria-label="Очистить поиск"
            onClick={() => {
              setQ("");
              input.current?.focus();
            }}
          >
            <X size={13} />
          </button>
        )}
      </label>
      <span className="sr-only" role="status">
        {looking ? (found.length ? `Найдено: ${found.length} ${plural(found.length, ["настройка", "настройки", "настроек"])}` : "Ничего не нашлось") : ""}
      </span>
      {phone && section && !looking && (
        <a className="set-back" href={href.settings()}>
          <ChevronLeft size={18} /> Все разделы
        </a>
      )}
      <div className="set-grid">
        {list ? (
          <nav className="card set-list" aria-label="Разделы настроек">
            {LIST.map((sec) => (
              <a key={sec.id} href={href.settings(sec.id)}>
                <span>
                  {sec.title}
                  <span className="faint">{sec.about}</span>
                </span>
                {sec.id === "updates" && behind && <span className="dot dot-amber" role="img" aria-label="вышли обновления" />}
                <ChevronRight size={16} className="faint" />
              </a>
            ))}
          </nav>
        ) : !phone && (
          <nav ref={nav} className="set-nav" aria-label="Разделы настроек">
            {LIST.map((sec) => (
              <a key={sec.id} className={`set-link ${!looking && sec.id === open.id ? "is-on" : ""}`} href={href.settings(sec.id)} aria-current={!looking && sec.id === open.id ? "page" : undefined}>
                {sec.title}
                {sec.id === "updates" && behind && <span className="dot dot-amber" role="img" aria-label="вышли обновления" />}
              </a>
            ))}
          </nav>
        )}
        <div className="set-main" hidden={list}>
          {list ? null : !looking ? (
            <section className="card set-card" aria-labelledby="set-title">
              <header className="set-head">
                <h2 id="set-title" className="card-title">
                  {open.title}
                </h2>
                <p className="faint">{open.about}</p>
              </header>
              {open.body ? open.body(c) : defs.filter((d) => d.section === open.id).map((d) => <SettingRow key={d.id} def={d} c={c} layout="page" />)}
            </section>
          ) : groups.length ? (
            groups.map(({ sec, rows }) => (
              <section key={sec.id} className="card set-card" aria-label={sec.title}>
                <header className="set-head">
                  <h2 className="card-title">
                    <a href={href.settings(sec.id)}>{sec.title}</a>
                  </h2>
                </header>
                {sec.id === "subscriptions" ? (
                  <div className="sub-list">
                    {rows.map((d) => (
                      <SettingRow key={d.id} def={d} c={c} layout="page" />
                    ))}
                  </div>
                ) : (
                  rows.map((d) => <SettingRow key={d.id} def={d} c={c} layout="page" />)
                )}
              </section>
            ))
          ) : (
            <div className="empty">
              <b>Ничего не нашлось</b>
              Попробуй другое слово: «лимит», «папка», «обход», «версия».
            </div>
          )}
        </div>
      </div>
    </>
  );
}
