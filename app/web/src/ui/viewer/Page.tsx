// Страница HTML в рамке без источника: ни панели, ни ядра её скрипты не видят.
import { useEffect, useRef, useState } from "react";
import { FRAME_ESCAPE, FRAME_PARTLY } from "../../../../core/view-rules.ts";
import { AWAY } from "../../lib/away.ts";
import { useLock } from "../../lib/lock.ts";
import { Miss, Wait, useLoad } from "./parts.tsx";
import type { ViewProps } from "./registry.tsx";

export function PageView({ f }: ViewProps) {
  // Под замком рамки нет: её звук снаружи не остановить, а билет страницы всё равно погас. Отперли — страница едет заново
  const locked = useLock() !== null;
  const { data, error, retry } = useLoad(() => (locked ? new Promise<string>(() => undefined) : f.page()), [f, locked]);
  const frame = useRef<HTMLIFrameElement>(null);
  const [partly, setPartly] = useState(false);
  // Сигналы присылает сама страница (framePage в core/view-rules.ts); слушаем только свою рамку
  useEffect(() => {
    const onMessage = (e: MessageEvent) => {
      if (!e.source || e.source !== frame.current?.contentWindow) return;
      if (e.data === FRAME_ESCAPE) frame.current.closest("dialog")?.close();
      if (e.data === FRAME_PARTLY && AWAY) setPartly(true);
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);
  if (error) return <Miss error={error} retry={retry} />;
  if (!data) return <Wait />;
  return (
    <>
      {partly && (
        <p className="fv-cut" role="note">
          Части страницы не загрузились: полностью она откроется дома.
        </p>
      )}
      <iframe ref={frame} className="fv-frame is-page" sandbox="allow-scripts" referrerPolicy="no-referrer" title={f.name} src={data} />
    </>
  );
}
