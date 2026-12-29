// Пароль и одноразовые коды входа издалека: scrypt, TOTP по RFC 6238, коды на бумаге. Криптография — из node:crypto.
import { createHash, createHmac, randomBytes, randomInt, scrypt, timingSafeEqual } from "node:crypto";

export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** 128 МБ и доли секунды на одну попытку: перебор украденного файла стоит дорого. */
const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };
export const hashPassword = (password: string, salt: string) =>
  new Promise<string>((done, no) => scrypt(password.normalize("NFKC"), Buffer.from(salt, "base64url"), 32, COST, (e, key) => (e ? no(e) : done(key.toString("base64url")))));

const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
export function base32(b: Buffer): string {
  let bits = 0, n = 0, out = "";
  for (const x of b) {
    n = ((n << 8) | x) & 0xffff;
    for (bits += 8; bits >= 5; bits -= 5) out += B32[(n >> (bits - 5)) & 31];
  }
  return bits ? out + B32[(n << (5 - bits)) & 31] : out;
}
export function unbase32(s: string): Buffer {
  let bits = 0, n = 0;
  const out: number[] = [];
  for (const c of s) {
    n = ((n << 5) | B32.indexOf(c)) & 0xffff;
    if ((bits += 5) >= 8) out.push((n >> (bits -= 8)) & 255);
  }
  return Buffer.from(out);
}

export const TOTP_STEP = 30;
export const totpStep = (now = Date.now()) => Math.floor(now / 1000 / TOTP_STEP);
/** Код интервала step (RFC 6238, SHA-1 — его ждут все приложения с кодами). */
export function totp(secret: Buffer, step: number, digits = 6): string {
  const at = Buffer.alloc(8);
  at.writeBigUInt64BE(BigInt(step));
  const h = createHmac("sha1", secret).update(at).digest();
  const from = h[19]! & 15;
  return String((h.readUInt32BE(from) & 0x7fffffff) % 10 ** digits).padStart(digits, "0");
}
/** Интервал, которому подходит код: нынешний и соседние (часы телефона отстают), но только новее after. null — не подошёл. */
export function totpMatch(secret: string, code: string, after: number, now = Date.now()): number | null {
  const key = unbase32(secret), given = Buffer.from(code), at = totpStep(now);
  return [at - 1, at, at + 1].find((s) => s > after && same(Buffer.from(totp(key, s)), given)) ?? null;
}

// Без похожих знаков: код читают с бумаги и вводят на телефоне
const PAPER = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
export const paperCode = () => Array.from({ length: 12 }, () => PAPER[randomInt(PAPER.length)]).join("");
export const showPaper = (c: string) => c.replace(/(.{4})(?=.)/g, "$1-");
/** Введённый код без пробелов и чёрточек, в верхнем регистре. */
export const typed = (s: string) => s.replace(/[\s-]/g, "").toUpperCase();

export const newSecret = () => base32(randomBytes(20));
export const newSalt = () => randomBytes(16).toString("base64url");
export const newToken = () => randomBytes(32).toString("base64url");
/** Код регистрации устройства: восемь цифр. */
export const pairCode = () => String(randomInt(1e8)).padStart(8, "0");
