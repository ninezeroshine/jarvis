// Управление доступом издалека. Расширить доступ (способ связи, программа, адрес, сервер, включение, новое устройство, пароль, коды) и сказать
// «это я» о новом устройстве можно только дома: у этих маршрутов нет away. Сузить — выключить, отключить устройство, выйти
// везде — откуда угодно.
import type { Route } from "../http.ts";
import type { Remote } from "../remote/index.ts";

export function remoteRoutes(d: { remote: Pick<Remote, "view" | "choose" | "install" | "name" | "link" | "server" | "on" | "off" | "pair" | "password" | "acceptPassword" | "codes" | "drop" | "known" | "exitAll"> }): Route[] {
  const { remote } = d;
  return [
    { method: "GET", away: "open", path: "/api/remote", run: ({ session }) => remote.view(session) },
    { method: "POST", away: "open", path: "/api/remote/off", run: ({ session }) => (remote.off(), remote.view(session)) },
    { method: "POST", away: "open", path: "/api/remote/logout-all", run: ({ session }) => (remote.exitAll(), remote.view(session)) },
    { method: "POST", away: "open", path: "/api/remote/devices/([\\w-]+)/off", run: ({ at, session }) => (remote.drop(at[0]), remote.view(session)) },
    { method: "POST", path: "/api/remote/devices/([\\w-]+)/known", run: ({ at }) => (remote.known(at[0]), remote.view(null)) },
    { method: "POST", path: "/api/remote/way", run: async ({ b }) => (await remote.choose(b.via, b.again === true, b.forget === true), remote.view(null)) },
    { method: "POST", path: "/api/remote/caddy", run: () => (remote.install(), remote.view(null)) },
    { method: "POST", path: "/api/remote/name", run: async ({ b }) => (await remote.name(b.origin, b.forget === true), remote.view(null)) },
    { method: "POST", path: "/api/remote/link", run: ({ b }) => (remote.link(b.line), remote.view(null)) },
    { method: "POST", path: "/api/remote/server", run: () => remote.server() },
    { method: "POST", path: "/api/remote/on", run: async () => (await remote.on(), remote.view(null)) },
    { method: "POST", path: "/api/remote/pair", run: () => remote.pair() },
    { method: "POST", path: "/api/remote/password", run: ({ b }) => remote.password(b.password) },
    { method: "POST", path: "/api/remote/password/confirm", run: ({ b }) => remote.acceptPassword(b.code) },
    { method: "POST", path: "/api/remote/codes", run: () => remote.codes() },
  ];
}
