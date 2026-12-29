// Видео и звук: всегда оригинал, кусками. Формат, который экран не играет, — карточка со «Скачать» и «Поделиться».
import { useEffect, useRef, useState, type SyntheticEvent } from "react";
import { Music } from "lucide-react";
import { lockedOut } from "../../lib/away.ts";
import { FileError } from "../../lib/files.ts";
import { touch } from "../../lib/phone.ts";
import { Miss, focusOn } from "./parts.tsx";
import { BROKEN } from "./Picture.tsx";
import type { ViewProps } from "./registry.tsx";

const Media = (tag: "video" | "audio") =>
  function MediaView({ f, bad, active }: ViewProps) {
    const [lost, setLost] = useState(false);
    const [blind, setBlind] = useState(false);
    /** Откуда играть: после замка — с того же места. try меняет элемент на новый. */
    const [seat, setSeat] = useState({ at: 0.001, try: 0 });
    const el = useRef<HTMLVideoElement & HTMLAudioElement>(null);
    // Ушли к соседнему снимку — это видео молчит
    useEffect(() => (active ? focusOn(el.current) : el.current?.pause()), [active, lost]);
    // Файл едет, пока играет: посреди него может прерваться связь и может закрыться замок
    const fail = async (error: MediaError | null) => {
      if (error?.code !== MediaError.MEDIA_ERR_NETWORK) return bad(touch() ? "Этот формат телефон не играет. Скачай файл или передай его в программу, которая его откроет." : BROKEN);
      const at = el.current?.currentTime || 0.001;
      if (await lockedOut()) setSeat((s) => ({ at, try: s.try + 1 }));
      else setLost(true);
    };
    // Испорченный файл бывает отвергнут раньше, чем React поставил видео на страницу: событие об этом уже не придёт
    useEffect(() => { if (el.current?.error) void fail(el.current.error); }, []); // eslint-disable-line react-hooks/exhaustive-deps
    if (lost) return <Miss error={new FileError("Связь прервалась посреди файла.", "down")} retry={() => setLost(false)} />;
    const own = { ref: el, controls: active, preload: "metadata", onError: (e: SyntheticEvent<HTMLMediaElement>) => void fail(e.currentTarget.error) } as const;
    return (
      <>
        {blind && (
          <p className="fv-cut" role="note">
            Картинки не видно: {touch() ? "телефон" : "браузер"} не знает кодек этого видео и играет только звук. Скачай файл — программа для видео его откроет.
          </p>
        )}
        <div className="fv-stage">
          {/* Незнакомый кодек картинки браузер ошибкой не называет: у такого видео просто нет ширины. #t — первый кадр: без него iPhone показал бы пустоту */}
          {tag === "video" ? (
            <video key={seat.try} {...own} src={`${f.url}#t=${seat.at}`} playsInline onLoadedMetadata={(e) => setBlind(!e.currentTarget.videoWidth)} />
          ) : (
            <>
              <Music size={40} strokeWidth={1.4} className="fv-note-pic" aria-hidden />
              <audio key={seat.try} {...own} src={seat.try ? `${f.url}#t=${seat.at}` : f.url} />
            </>
          )}
        </div>
      </>
    );
  };
export const VideoView = Media("video");
export const SoundView = Media("audio");
