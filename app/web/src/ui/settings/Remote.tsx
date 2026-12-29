// Раздел «Доступ издалека»: порядок строк и первая настройка по шагам. Связь — RemoteLink.tsx, устройства и вход —
// RemoteDevices.tsx. Дома здесь всё управление, издалека — только то, что доступ сужает: отключить, выйти, выключить
// (docs/boundaries/remote.md). Остальное там не прячем молча, а говорим, где это делают.
import { useEffect, useRef } from "react";
import { AWAY } from "../../lib/away.ts";
import { loadRemote, useStore } from "../../lib/store.ts";
import type { RemoteView } from "../../lib/types.ts";
import { LoadError, useNow } from "../primitives.tsx";
import { DeviceRow, Exit, Log, Pair, Password } from "./RemoteDevices.tsx";
import { AddressStep, Domain, Main, Name, Program, Progress, Server, Tailscale, Way, WayStep } from "./RemoteLink.tsx";
import type { Step } from "./RemoteParts.tsx";

/** Подключён ли хоть один телефон: ждущий «Это я» ещё не подключён. */
const paired = (v: RemoteView) => v.devices.some((d) => d.kind === "passkey" && !d.waits);

/**
 * Первая настройка: способ, адрес, телефон. Идёт, пока не подключён телефон; дальше раздел показывает те же строки без
 * номеров. Сделан ли шаг, видно по состоянию ядра: закрытая страница и перезапуск порядок не сбивают.
 */
function Setup({ v }: { v: RemoteView }) {
  const local = !!v.origin?.startsWith("http:"); // стенд без интернета: ни сервера, ни домена ему не нужно
  // Адрес уже открывался — короткий обрыв связи не должен убрать с экрана код для телефона
  const opened = useRef<string | null>(null);
  if (v.tunnel.stage === "up" || (local && v.on)) opened.current = v.origin;
  const done = [local || v.via === "funnel" || !!v.server, !!v.origin && opened.current === v.origin, paired(v)];
  const at = done.indexOf(false);
  const step = (i: number): Step => ({ n: i + 1, state: i < at || at < 0 ? "done" : i === at ? "now" : "later" });
  return (
    <>
      <Progress v={v} title={at < 0 ? "Готово: Jarvis открывается издалека" : `Настройка: шаг ${at + 1} из ${done.length}`} />
      <ol className="rem-setup">
        <WayStep v={v} step={step(0)} />
        <AddressStep v={v} step={step(1)} />
        <Pair v={v} step={step(2)} />
      </ol>
    </>
  );
}

export function RemoteSection() {
  const v = useStore((s) => s.remote);
  const error = useStore((s) => s.remoteError);
  const now = useNow(30e3);
  const asked = useRef(false), setup = useRef(false);
  // Событие могло пройти мимо, пока раздел был закрыт
  useEffect(() => {
    if (!asked.current) void loadRemote();
    asked.current = true;
  }, []);
  if (!v) return error ? <LoadError title="Доступ издалека не загрузился" error={error} onRetry={() => void loadRemote()} /> : <div className="skel rem-skel" role="status" aria-label="Загружаю доступ издалека" />;
  const n = v.devices.length, joined = v.devices.filter((d) => !d.waits).length;
  // Подключился первый телефон — шаги остаются на экране до ухода из раздела: иначе итог исчез бы вместе с ними
  setup.current ||= !AWAY && !paired(v);
  return (
    <div className="rem">
      {error && <LoadError title="Состояние не обновилось" error={error} onRetry={() => void loadRemote()} stale />}
      {setup.current ? (
        <Setup v={v} />
      ) : (
        <>
          <Main v={v} />
          {!AWAY && (
            <>
              {v.via === "funnel" ? (
                <Tailscale v={v} />
              ) : (
                !v.program.fine && <Program v={v} />
              )}
              <Name v={v} />
              {v.via !== "funnel" && (
                <>
                  <Server v={v} />
                  <Domain v={v} />
                </>
              )}
              <Way v={v} />
              <Pair v={v} />
            </>
          )}
        </>
      )}
      {(n > 0 || !setup.current) && (
        <>
          <h3 className="rem-title">
            Подключённые устройства {joined > 0 && <span className="faint num">{joined}</span>}
          </h3>
          {n ? (
            <ul className="rem-list">
              {v.devices.map((d) => (
                <DeviceRow key={d.id} d={d} now={now} />
              ))}
            </ul>
          ) : (
            <p className="set-calm">Пока ни одного устройства.</p>
          )}
          <Exit v={v} />
        </>
      )}
      {AWAY ? <p className="set-calm">Добавить устройство, задать пароль, сменить адрес и включить доступ можно только на домашнем компьютере.</p> : (n > 0 || !setup.current || v.password) && <Password v={v} />}
      <Log log={v.log} now={now} />
    </div>
  );
}
