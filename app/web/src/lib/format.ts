// Русские подписи: время, объёмы, склонения. Всё детерминированное — здесь, а не в разметке.
import { TIER_WORDS, parseTier } from "../../../core/engines/tiers.ts";

export function plural(n: number, forms: [string, string, string]): string {
  const a = Math.abs(n) % 100, b = a % 10;
  if (a > 10 && a < 20) return forms[2];
  if (b > 1 && b < 5) return forms[1];
  if (b === 1) return forms[0];
  return forms[2];
}

const nf = new Intl.NumberFormat("ru-RU");
export const num = (n: number) => nf.format(Math.round(n));

/** 1 234 → «1,2 тыс», 1 059 394 → «1,06 млн». */
export function compact(n: number): string {
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${(n / 1e3).toFixed(n < 1e4 ? 1 : 0).replace(".", ",")} тыс`;
  if (n < 1e9) return `${(n / 1e6).toFixed(n < 1e7 ? 2 : 1).replace(".", ",")} млн`;
  return `${(n / 1e9).toFixed(2).replace(".", ",")} млрд`;
}

/** Токены коротко: «290K», «1,06M» — для плотных мест вроде дорожек. */
export function tok(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1e6) return `${Math.round(n / 1e3)}K`;
  return `${(n / 1e6).toFixed(2).replace(".", ",").replace(/0$/, "")}M`;
}

const MONTHS = ["янв", "фев", "мар", "апр", "мая", "июн", "июл", "авг", "сен", "окт", "ноя", "дек"];
const WEEKDAYS = ["вс", "пн", "вт", "ср", "чт", "пт", "сб"];
const pad = (n: number) => String(n).padStart(2, "0");

export function hhmm(t: number): string {
  const d = new Date(t);
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function dayMonth(t: number): string {
  const d = new Date(t);
  return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** «сб 01:00» для ближних дат, «21 ноя 01:00» для дальних. */
export function whenShort(t: number, now = Date.now()): string {
  const d = new Date(t);
  return Math.abs(t - now) < 6 * 86400e3 ? `${WEEKDAYS[d.getDay()]} ${hhmm(t)}` : `${dayMonth(t)} ${hhmm(t)}`;
}

/** Сколько прошло: «только что», «5 мин», «3 ч», «вчера», «4 дн», «12 окт». */
export function ago(t: number | null | undefined, now = Date.now()): string {
  if (!t) return "—";
  const s = Math.max(0, (now - t) / 1000);
  if (s < 45) return "только что";
  if (s < 3600) return `${Math.round(s / 60)} мин назад`;
  if (s < 86400) return `${Math.round(s / 3600)} ч назад`;
  const days = Math.floor(s / 86400);
  if (days === 1) return "вчера";
  if (days < 7) return `${days} ${plural(days, ["день", "дня", "дней"])} назад`;
  return dayMonth(t);
}

/** Длительность: «1 д 13 ч», «4 ч 20 мин», «12 мин». */
export function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  const d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60), mm = m % 60;
  if (d) return `${d} д ${h} ч`;
  if (h) return `${h} ч ${mm} мин`;
  return `${mm} мин`;
}

export function dayKey(t: number): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/**
 * Названия моделей из списка ядра. Модель другой программы-исполнителя приходит как «<программа>/<модель>»:
 * её название панель берёт отсюда, а не собирает из id.
 */
let modelTitles = new Map<string, string>();
export function setModelTitles(list: readonly { value: string; label: string }[]) {
  modelTitles = new Map(list.map((m) => [m.value, m.label]));
}

/**
 * Имя модели без префикса и приставки «claude-», с версией через точку. Модель другой программы — по названию из
 * списка ядра. Ссылка на уровень («tier:mid», «codex/tier:mid») — словом уровня и моделью уровня сейчас; в списке её нет
 * (программу выключили) — словом уровня и, если программа названа в ссылке, ею: «Рабочая (codex)».
 */
export function modelName(m: string | null | undefined): string {
  if (!m) return "—";
  const at = m.indexOf("/");
  const tier = parseTier(m.slice(at + 1));
  if (tier) return modelTitles.get(m)?.replace(" — сейчас ", " · ") ?? `${TIER_WORDS[tier][0]!.toUpperCase()}${TIER_WORDS[tier].slice(1)}${at > 0 ? ` (${m.slice(0, at)})` : ""}`;
  if (at >= 0) return modelTitles.get(m) ?? m.slice(at + 1);
  const x = m.replace(/^claude-/, "").replace(/\[.*\]$/, "");
  const mm = x.match(/^([a-z]+)-(\d+)-(\d+)/);
  return mm ? `${mm[1]} ${mm[2]}.${mm[3]}` : x;
}
