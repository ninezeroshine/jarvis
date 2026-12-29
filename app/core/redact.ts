// Фильтр секретов для текста из истории сессий, который попадает в файлы Джарвиса (они лежат в git)
// или в контекст модели. Ловит ключи известных форматов, пары «ключ=значение», почту и длинные токены.

const RULES: [RegExp, string][] = [
  [/\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}/g, "[ключ]"],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[ключ]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[ключ]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[ключ]"],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, "[ключ]"],
  [/\bxox[baprs]-[A-Za-z0-9-]{10,}/g, "[ключ]"],
  [/\b\d{8,10}:[A-Za-z0-9_-]{30,}\b/g, "[ключ]"], // токен Telegram-бота
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, "[токен]"], // JWT
  [/\b(Bearer)\s+[A-Za-z0-9._~+/-]{16,}=*/g, "$1 [скрыто]"],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[почта]"],
];

// Пара «ключ=значение». \b в JS не работает с кириллицей, поэтому русские слова — без него.
const PAIR = /(\b(?:token|password|passwd|pwd|secret|api[_-]?key|access[_-]?key)|пароль|токен|ключ)(\s*[:=]\s*)(["']?[^\s"',;]{6,})/gi;
/** Вызов функции или чтение окружения: значения ключа в коде нет. Цифра или незакрытая скобка — уже не вызов: `Qwerty12(3zz`. */
const CODE_VALUE = /^(?:[A-Za-z_$.]+\([^()\d\n]*\)|(?:process|import\.meta)\.env\b|os\.environ\b)/;
/**
 * Значение пары похоже на секрет: есть цифра, спецзнак или заглавная буква внутри слова. Иначе это тип (`password: string`)
 * или обычная фраза («Ключ: проверка прошла»). Слитное `ИМЯ=значение` — запись .env: там скрывается любое, и похожее на код.
 * line — значение до конца строки: у вызова с пробелами и запятыми скобка закрывается дальше самого значения.
 */
const pairSecret = (sep: string, v: string, line: string) => sep === "=" || (!CODE_VALUE.test(line) && /\d|[!@#$%^*~]|[a-zа-яё][A-ZА-ЯЁ]/.test(v));

// Длинный токен без известного формата похож на секрет, только если в нём есть цифры и при этом
// заглавные буквы или нет дефисов (base64, hex). Длинные имена в kebab-case — это идентификаторы.
const LONG = /\b[A-Za-z0-9+/_-]{40,}={0,2}/g;
const looksSecret = (m: string) => /\d/.test(m) && (/[A-Z]/.test(m) || !m.includes("-"));
/**
 * Начало слова, с которого пишут путь: диск, ./, ../, ~/, корни Unix. Просто «/» не годится: с него может начинаться ключ
 * в base64, а части такого ключа между «/» похожи на имена папок.
 */
const PATH_START = /(?:^|[\s"'`(<[{=«:,;])(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|~[\\/]|\/(?:[A-Za-z]|home|usr|var|etc|opt|tmp|mnt|srv|root|Users)\/)[^\s"'`<>«»;]*$/;
/** 40 шестнадцатеричных знаков бывают и у токенов: коммитом считается только названное коммитом. */
const COMMIT_BEFORE = /(?:commit|коммит[а-яё]*|sha(?:-?1)?|hash|х[еэ]ш[а-яё]*)[\s:=«"'`(#]{1,4}$/i;

/** Длинная строка: секрет скрывается, в пути — только часть, которая сама похожа на секрет. */
function maskLong(m: string, at: number, text: string): string {
  if (!looksSecret(m)) return m;
  const before = text.slice(Math.max(0, at - 400), at);
  if (/^[0-9a-f]{40}$/.test(m) && COMMIT_BEFORE.test(before)) return m;
  // путь виден по началу слова или по расширению файла после него; начало могло войти в саму строку (/c/Users/…)
  const isPath = PATH_START.test(before) || PATH_START.test(before + m.slice(0, m.indexOf("/") + 1)) || (m.includes("/") && /^\.[a-z]{1,5}\d?(?![\w])/.test(text.slice(at + m.length, at + m.length + 8)));
  return isPath ? m.split("/").map((p) => (p.length >= 40 && looksSecret(p) ? "[скрыто]" : p)).join("/") : "[скрыто]";
}

// Значения из хранилища ключей (vault.ts) — точным совпадением, до правил: правило могло бы изменить
// часть значения, и точное совпадение его бы уже не нашло. Хранилище не принимает значения короче
// MIN_SECRET (vault.ts): короткое слово или число съело бы обычный текст.
export const MIN_SECRET = 12;
let exact: string[] = [];
let stamp = 0;
/** Номер набора значений хранилища: сменился — то, что замаскировано раньше, надо маскировать заново (журнал запуска). */
export const vaultStamp = () => stamp;
export function setVaultSecrets(values: string[]) {
  stamp++;
  exact = [...new Set(values.filter((v) => v.length >= MIN_SECRET))].sort((a, b) => b.length - a.length);
}

/** Только точные значения хранилища в тексте: результаты инструментов Джарвиса, отчёты. */
export function maskVault(s: string): string {
  if (!exact.length) return s;
  let out = s;
  for (const v of exact) if (out.includes(v)) out = out.split(v).join("[ключ]");
  return out;
}

/** Сколько знаков в конце текста — начало значения хранилища, которое ещё не пришло целиком; короче пяти знаков не в счёт. */
export function vaultPart(s: string): number {
  let n = 0;
  for (const v of exact) for (let k = Math.min(v.length - 1, s.length); k > Math.max(n, 4); k--) if (s.endsWith(v.slice(0, k))) n = k;
  return n;
}

/** Ссылка на переменную окружения вместо самого значения: %NAME%, $NAME, ${NAME}, $env:NAME. */
const ENV_REF = /%\w+%|\$\{\w+\}|\$(?:env:)?\w+/gi;
/** Ключ в тексте команды там, где правила истории его не ждут: OPENAI_API_KEY=…, --token …, логин с паролем в адресе. */
const COMMAND_SECRETS = [
  /(?:token|password|passwd|passphrase|pwd|secret|(?:api|access|secret|private|auth)[_-]?key|пароль|токен|ключ)=["']?[^\s"'&|<>]{6,}/i,
  /[A-Z0-9_]KEY=["']?[^\s"'&|<>]{6,}/,
  /(?:^|\s)--?[\w-]*(?:token|password|passwd|passphrase|secret|api-?key|access-?key)\s+["']?(?!-)[^\s"'&|<>]{6,}/i,
  /:\/\/[^\s/:@]+:[^\s/@]{3,}@/,
];
/** В тексте команды лежит сам ключ, а не ссылка на переменную. Почта — не ключ, относительный путь в команде — тоже. */
export function secretIn(command: string): boolean {
  const s = command.replace(ENV_REF, "$").replace(/(^|[\s"'=])(?=[\w.-]+\/[\w.-])/g, "$1./");
  const marks = (t: string) => t.match(/\[(?:ключ|токен|скрыто)\]/g)?.length ?? 0;
  return maskVault(command) !== command || COMMAND_SECRETS.some((re) => re.test(s)) || marks(redact(s)) > marks(s);
}

/**
 * То же для данных перед сериализацией в ответ ядра или событие панели: маскируются только строковые
 * значения. Имена полей и числа не трогаются, поэтому ответ остаётся тем же JSON с теми же ключами.
 */
export function maskDeep<T>(v: T): T {
  if (!exact.length) return v;
  const walk = (x: unknown): unknown => {
    if (typeof x === "string") return maskVault(x);
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object") {
      if (typeof (x as { toJSON?: unknown }).toJSON === "function") return walk((x as { toJSON: () => unknown }).toJSON());
      const o: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(x)) o[k] = walk(val);
      return o;
    }
    return x;
  };
  return walk(v) as T;
}

export function redact(s: string): string {
  let out = maskVault(s);
  for (const [re, to] of RULES) out = out.replace(re, to);
  out = out.replace(PAIR, (all: string, name: string, sep: string, v: string, at: number, text: string) => {
    const from = at + all.length - v.length;
    return pairSecret(sep, v.replace(/^["']/, ""), text.slice(from, from + 300)) ? `${name}${sep}[скрыто]` : all;
  });
  return out.replace(LONG, maskLong);
}
