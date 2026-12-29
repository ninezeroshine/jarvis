// Первый запуск: три шага на одной странице — подписки, основная, папки. Стоит на месте главного экрана, пока ядро
// говорит setupDone: false, и открывается заново из раздела «Подписки».
import { ArrowRight } from "lucide-react";
import { useCallback, useState } from "react";
import type { Settings } from "../lib/types.ts";
import { refreshModels, saveSettings, useModels } from "../lib/control.ts";
import { go, href } from "../lib/router.ts";
import { currentMain, setupMay, setupPlan, startProblem, type SetupSaid, type SetupState } from "../lib/settings.ts";
import { LoadError, Reveal } from "../ui/primitives.tsx";
import { FolderList, MemoryFolder } from "../ui/settings/Folders.tsx";
import { useNames } from "../ui/settings/names.ts";
import { useJarvisSettings } from "../ui/settings/registry.tsx";
import { RowStatus, useRowAct } from "../ui/settings/save.tsx";
import { SubscriptionCard } from "../ui/settings/Subscriptions.tsx";

export function SetupPage() {
  const { settings, setLocal, error, retry } = useJarvisSettings();
  return (
    <div className="page setup-page">
      <Reveal className="page-head">
        <div>
          <h1 className="page-title">Настроим Jarvis</h1>
          <p className="page-sub">Всё это потом меняется в настройках.</p>
        </div>
      </Reveal>
      {settings ? <Steps s={settings} onSaved={setLocal} /> : error ? <LoadError title="Ядро не ответило" error={error} onRetry={retry} /> : <div className="skel" style={{ height: 420 }} role="status" aria-label="Загружаю" />}
    </div>
  );
}

function Steps({ s, onSaved }: { s: Settings; onSaved: (s: Settings) => void }) {
  const models = useModels();
  const names = useNames(s);
  const { said, act, busy } = useRowAct();
  const list = s.engineList ?? [];
  const again = s.setupDone === true;
  /** Что ответила каждая программа и что человек отметил сам; остальное решает setupPlan. */
  const [state, setState] = useState<SetupState>({});
  const [chosen, setChosen] = useState<Record<string, boolean>>({});
  const [mainPick, setMain] = useState<string | null>(null);
  const [split, setSplit] = useState(false);
  const [savedChoice, setSavedChoice] = useState<{ chosen: typeof chosen; mainPick: string | null } | null>(null);
  const choiceIsSaved = savedChoice?.chosen === chosen && savedChoice.mainPick === mainPick;
  const onState = useCallback((id: string, said: SetupSaid) => setState((m) => ({ ...m, [id]: said })), []);

  const ready = list.filter((e) => state[e.id]?.ready);
  const { picked, able, main, patch } = setupPlan(list, { state, chosen, again, mainPick, current: currentMain(s, models) });
  const why =
    startProblem({ checking: list.some((e) => state[e.id]?.checking ?? e.card), ready: ready.length, picked: picked.filter((e) => ready.includes(e)).length }) ??
    (main ? null : "Среди отмеченных нет подписки, на которой Джарвис умеет разговаривать.");

  const start = async () => {
    const done = await act(
      async () => {
        // Сначала подписки: ядро ждёт их списки моделей, и только по ним можно разделить обязанности
        if (Object.keys(patch).length) {
          onSaved(await saveSettings(patch));
          setSavedChoice({ chosen, mainPick });
        }
        return saveSettings({ ...(split && picked.length > 1 ? { rolesPreset: "split" as const } : {}), setupDone: true });
      },
      { wait: "Включаю подписки и спрашиваю их о моделях…", ok: "Готово", fail: "Не получилось начать" },
    );
    if (!done) return;
    onSaved(done);
    void refreshModels(false);
    go(href.jarvis());
  };
  const closeLabel = again ? "Закрыть" : "Перейти в Jarvis";
  const skip = async () => {
    if (again) return go(href.settings("subscriptions"));
    const r = await act(() => saveSettings({ setupDone: true }), { wait: "Сохраняю…", ok: "Готово", fail: "Не сохранилось" });
    if (!r) return;
    onSaved(r);
    go(href.jarvis());
  };

  return (
    <>
      <section className="card set-card" aria-labelledby="setup-1">
        <header className="set-head">
          <h2 id="setup-1" className="card-title">
            1. Какие у тебя подписки?
          </h2>
          <p className="faint">{again ? "Отмечены те, что включены сейчас." : "Хватит одной. Готовые уже отмечены."}</p>
        </header>
        {list.length ? (
          <div className="sub-list">
            {list.map((e) => (
              <SubscriptionCard key={e.id} e={e} c={{ s, models, onSaved }} setup={{ picked: picked.includes(e), may: setupMay(e, state, again), onPick: (on) => setChosen((m) => ({ ...m, [e.id]: on })), onState }} />
            ))}
          </div>
        ) : (
          <p className="set-calm">Перезапусти ядро, чтобы увидеть подписки.</p>
        )}
      </section>

      {picked.length > 1 && (
        <Reveal as="section" className="card set-card">
          <header className="set-head">
            <h2 id="setup-2" className="card-title">
              2. Какая основная?
            </h2>
            <p className="faint">На ней Джарвис разговаривает и правит файлы.</p>
          </header>
          <div className="setup-main" role="radiogroup" aria-labelledby="setup-2">
            {able.map((e) => (
              <label key={e.id} className="set-check">
                <input type="radio" name="setup-main" checked={main?.id === e.id} onChange={() => setMain(e.id)} />
                <span>{names[e.id] ?? e.title}</span>
              </label>
            ))}
          </div>
          <label className="set-check setup-split">
            <input type="checkbox" checked={split} onChange={(x) => setSplit(x.target.checked)} />
            <span>
              Разделить обязанности
              <span className="faint">Поиск, сводки и проверку чужой работы возьмут остальные подписки, основная потратится медленнее</span>
            </span>
          </label>
        </Reveal>
      )}

      <section className="card set-card" aria-labelledby="setup-3">
        <header className="set-head">
          <h2 id="setup-3" className="card-title">
            {picked.length > 1 ? "3" : "2"}. Где твои проекты?
          </h2>
          <p className="faint">Каждая папка внутри — отдельный проект.</p>
        </header>
        <div className="setup-folders">
          <FolderList kind="roots" onSaved={onSaved} />
          <h3>Память Джарвиса</h3>
          <p className="set-about">Заметки о проектах и задачах. Обычное место подойдёт почти всем.</p>
          <MemoryFolder s={s} onSaved={onSaved} />
        </div>
      </section>

      <footer className="setup-foot">
        <button type="button" className="btn btn-primary" onClick={() => void start()} disabled={!!why || busy} aria-describedby="setup-why">
          Начать <ArrowRight size={14} />
        </button>
        <button type="button" className="btn btn-ghost" onClick={() => void skip()} disabled={busy}>
          {savedChoice ? closeLabel : again ? "Закрыть без изменений" : "Пропустить, настрою сам"}
        </button>
        <p id="setup-why" className="faint" aria-live="polite">
          {choiceIsSaved && said?.tone === "bad" && (
            <>Выбор подписок уже сохранён. {!why && "Чтобы завершить настройку, нажми «Начать» ещё раз."}</>
          )}
          {why}
        </p>
        <RowStatus said={said} />
      </footer>
    </>
  );
}
