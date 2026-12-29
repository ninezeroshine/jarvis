// Записи домена: куда ведёт имя панели и кому оно разрешает сертификат. Спрашиваются серверы самого домена: общие, получив
// «такого имени нет», помнят это до часа, и телефон после настройки ещё долго не находил бы адрес.
import { Resolver } from "node:dns/promises";

/** null — узнать не вышло: это не «записи нет». */
export interface Records {
  a: string[] | null;
  /** Значения записей CAA с тегом issue. */
  caa: string[] | null;
}

const asker = (servers?: string[]) => {
  const r = new Resolver({ timeout: 3000, tries: 1 });
  if (servers) r.setServers(servers);
  return r;
};
/** Адреса, которые вместо настоящих подставляет VPN на этом компьютере. */
const fake = (ip: string) => /^198\.1[89]\./.test(ip);
/** «jarvis.co.uk»: выше имени уже не домен человека, а общая зона. */
const SHARED = /^(?:ac|co|com|edu|gov|in|me|net|org)\.[a-z]{2}$/;

/** Серверы домена, которому принадлежит имя. zone — домен, если он известен заранее. */
async function serversOf(name: string, zone?: string): Promise<string[]> {
  const parent = name.slice(name.indexOf(".") + 1);
  for (let z = zone ?? (parent.includes(".") && !SHARED.test(parent) ? parent : name); z.includes("."); z = z.slice(z.indexOf(".") + 1)) {
    const names = await asker().resolveNs(z).catch(() => []);
    if (names.length) return (await Promise.all(names.slice(0, 4).map((n) => asker().resolve4(n).catch(() => [])))).flat().filter((ip) => !fake(ip));
  }
  return [];
}

const nothing = (e: NodeJS.ErrnoException) => (e.code === "ENODATA" || e.code === "ENOTFOUND" ? [] : null);

/** Запасной путь, если до серверов домена не дойти (VPN перехватывает DNS): общий DNS по HTTPS. */
async function overHttps(name: string, type: "A" | "CAA"): Promise<string[] | null> {
  try {
    const r = await fetch(`https://dns.google/resolve?name=${encodeURIComponent(name)}&type=${type}`, { signal: AbortSignal.timeout(5000), redirect: "error" });
    const j = (await r.json()) as { Status?: number; Answer?: { type?: number; data?: string }[] };
    if (j.Status !== 0 && j.Status !== 3) return null;
    return (j.Answer ?? []).filter((x) => x.type === (type === "A" ? 1 : 257)).map((x) => String(x.data));
  } catch {
    return null;
  }
}

/** Значение issue из записи вида `0 issue "letsencrypt.org;…"`; чужой вид — null. */
const issueOf = (s: string): string | null => /^\d+\s+issue\s+"?([^"]*)"?$/i.exec(s.trim())?.[1] ?? null;

export async function records(name: string, zone?: string): Promise<Records> {
  const servers = await serversOf(name, zone);
  let a: string[] | null = null, caa: string[] | null = null;
  if (servers.length) {
    const r = asker(servers);
    [a, caa] = await Promise.all([r.resolve4(name).catch(nothing), r.resolveCaa(name).then((l) => l.flatMap((x) => (x.issue === undefined ? [] : [x.issue])), nothing)]);
    if (a?.some(fake)) a = null;
  }
  a ??= (await overHttps(name, "A"))?.filter((ip) => !fake(ip)) ?? null;
  if (!caa) {
    const got = await overHttps(name, "CAA"), values = got?.filter((s) => !/^\d+\s+(?:issuewild|iodef|issuemail|issuevmc)\b/i.test(s)).map(issueOf);
    caa = values?.every((v) => v !== null) ? values : null;
  }
  return { a, caa };
}

/** Адрес внутренней сети: снаружи по нему не прийти, и сверять с ним запись домена незачем. */
export const inner = (ip: string): boolean => /^(?:0|10|127)\.|^192\.168\.|^169\.254\.|^172\.(?:1[6-9]|2\d|3[01])\.|^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip);
