// Кнопки доступа издалека (core/routes/remote.ts). Ответ с состоянием сразу ложится в общий снимок: и раздел настроек, и
// строка острова видят его, не дожидаясь события.
import { closed, finish, leave } from "./away.ts";
import { post } from "./control.ts";
import { loadRemote, setRemote } from "./store.ts";
import type { RemoteDevice, RemoteView } from "./types.ts";

const change = async (path: string, body: object = {}) => setRemote(await post<RemoteView>(`/api/remote${path}`, body));

export const installProgram = () => change("/caddy");
export const turnOn = () => change("/on");
/** Способ связи. again — тот же способ с новым именем; forget — согласие отключить устройства: они привязаны к имени. */
export const chooseWay = (via: "server" | "funnel", o: { again?: boolean; forget?: boolean } = {}) => change("/way", { via, ...o });
export const saveName = (origin: string, forget: boolean) => change("/name", { origin, forget });
/** Первая настройка: имя домена названо — доступ включается сразу, дальше ядро само ждёт записи и сертификат. */
export const openAt = async (name: string) => {
  await saveName(name, false);
  await turnOn();
};
export const saveLink = (line: string) => change("/link", { line });
/** Издалека своё устройство уходит на вход сразу: обратно оно вернётся только кодом из дома. */
export const dropDevice = ({ id, here }: RemoteDevice) => {
  const drop = () => change(`/devices/${encodeURIComponent(id)}/off`);
  return here ? finish(drop, leave) : drop();
};
export const itsMe = (id: string) => change(`/devices/${encodeURIComponent(id)}/known`);

/** Издалека выключение закрывает и эту страницу: вернуться на неё нельзя, поэтому она говорит, что случилось. */
export const turnOff = () =>
  finish(() => change("/off"), () => closed("Доступ издалека выключен", "Включить его снова можно только на домашнем компьютере, в настройках Jarvis."));
export const exitAll = () => finish(() => change("/logout-all"), leave);

/** Команда для сервера: script — читаемый текст, paste — он же одной вставкой для терминала. */
export const serverSetup = () => post<{ script: string; paste: string }>("/api/remote/server", {});

export interface Pairing {
  code: string;
  until: number;
  url: string;
}
/** Состояние перечитано до ответа: по нему видно, что код взят или сгорел. */
export async function pair(): Promise<Pairing> {
  const p = await post<Pairing>("/api/remote/pair", {});
  await loadRemote();
  return p;
}

export const newPassword = (password: string) => post<{ secret: string; uri: string }>("/api/remote/password", { password });
const codes = async (path: string, body: object) => {
  const r = await post<{ codes: string[] }>(path, body);
  void loadRemote();
  return r.codes;
};
export const acceptPassword = (code: string) => codes("/api/remote/password/confirm", { code });
export const newCodes = () => codes("/api/remote/codes", {});
