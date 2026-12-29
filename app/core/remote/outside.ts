// Где у панели вход снаружи: порты слушателя и Caddy и внешнее имя. По ним правила закрывают вход от агентов — командам
// (core/commands.ts) и браузеру (core/browser.ts). Порты постоянные: правило знает их и до включения доступа.
import { domainToUnicode } from "node:url";
import { PORT } from "../paths.ts";

/** Порт внешнего слушателя ядра (core/remote/index.ts) и порт Caddy перед ним (core/remote/tunnel.ts). */
export const GATE_PORT = PORT + 2, CADDY_PORT = PORT + 3;

let host: string | null = null;
let said: RegExp | null = null;

const literal = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Имя панели в интернете: действует и при выключенном доступе — его могут включить посреди запуска агента. */
export function setOutside(origin: string | null): void {
  const name = origin ? new URL(origin).hostname : null;
  host = name === "localhost" ? null : name;
  said = host ? new RegExp(`(?<![\\p{L}\\d_-])(?:${[...new Set([host, domainToUnicode(host)])].filter(Boolean).map(literal).join("|")})(?![\\p{L}\\d_-])`, "iu") : null;
}

export const outsideHost = (): string | null => host;

/** Узел адреса — панель снаружи. */
export const isOutside = (hostname: string): boolean => host !== null && hostname.toLowerCase().replace(/\.$/, "") === host;

/** Текст называет панель снаружи: имя как есть, кириллицей или в адресе с %-кодами. */
export function namesOutside(text: string): boolean {
  if (!said) return false;
  return said.test(text) || (text.match(/\bhttps?:\/\/[^\s'"`<>)\\]+/gi) ?? []).some((u) => isOutside(URL.parse(u)?.hostname ?? ""));
}
