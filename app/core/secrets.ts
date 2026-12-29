// Имена файлов с секретами — один список на всё ядро: разведка и Джарвис, автоодобрение команд и правок, копия проекта
// для консультанта, черновики, отправка файла на сайт. Разные списки в этих местах расходились: файл, закрытый
// консультанту, читала разведка на той же чужой программе. Добавка поверх списка — только там, где нужна своя (сервер
// по ssh — REMOTE_SECRET в core/commands.ts).

const NAMES = new RegExp(
  "^(" +
    [
      // Образец переменных (.env.example, .env.local.sample) значений не хранит: по нему видно, какие ключи нужны проекту
      "\\.env(?!(\\..*)?\\.(example|sample|template|dist)$)(\\..*)?", "\\.envrc", "\\.dev\\.vars", "local\\.settings\\.json",
      ".*\\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|tfvars|tfstate)(\\.backup)?",
      "id_(rsa|dsa|ecdsa|ed25519).*",
      "\\.npmrc", "\\.netrc", "\\.pypirc", "\\.git-credentials", "\\.htpasswd",
      "\\.credentials.*", "\\.claude\\.json.*", "credentials(\\.(json|ya?ml|toml|ini|txt|csv|xml|db))?", "client_secret.*\\.json",
      "service[-_]?account.*\\.json", ".*firebase-adminsdk.*\\.json", "secrets?\\.(json|ya?ml|toml|env|txt)",
      "vault(\\..+)?\\.json(\\.tmp)?", "jarvis-keys-.*\\.json",
      // Пароли, выгруженные из браузера («Chrome Passwords.csv», второй раз — «… (1).csv») или записанные владельцем
      ".*passwords( \\(\\d+\\))?\\.csv", "пароли( \\(\\d+\\))?\\..*",
    ].join("|") +
    ")$",
);

/** Файл секретов по имени (последнее звено пути, регистр любой): .env в любом виде, ключи и их хранилища, учётные данные. */
export function secretName(base: string): boolean {
  return NAMES.test(base.toLowerCase());
}

/**
 * Те же имена шаблонами ripgrep: дописываются к поиску Grep после его собственного glob. У ripgrep побеждает последний
 * подходящий шаблон, а явный glob отменяет .gitignore — без исключения «все файлы» выдало бы и содержимое .env.
 * Claude Code делит поле glob по пробелам и по запятым вне фигурных скобок. Регистр имени здесь важен, и образцы
 * (.env.example) в поиск тоже не попадают: вернуть один файл поверх исключения ripgrep не умеет, их читает Read. Файла
 * credentials без расширения здесь нет: тот же шаблон молча выбросил бы из поиска папку src/credentials.
 */
export const SECRET_EXCLUDE = [
  "**/.env*", "**/.dev.vars", "**/local.settings.json",
  "**/*.{pem,key,p12,pfx,jks,keystore,kdbx,ppk,tfvars,tfstate}", "**/*.{pem,key,p12,pfx,jks,keystore,kdbx,ppk,tfvars,tfstate}.backup",
  "**/id_{rsa,dsa,ecdsa,ed25519}*",
  "**/.{npmrc,netrc,pypirc,git-credentials,htpasswd}", "**/.credentials*", "**/.claude.json*",
  "**/credentials.{json,yaml,yml,toml,ini,txt,csv,xml,db}", "**/client_secret*.json",
  "**/service{-,_}account*.json", "**/serviceaccount*.json", "**/*firebase-adminsdk*.json",
  "**/{secret,secrets}.{json,yaml,yml,toml,env,txt}", "**/vault.json*", "**/vault.*.json*", "**/jarvis-keys-*.json",
  "**/*{passwords,Passwords}.csv", "**/*{passwords,Passwords}?(*).csv", "**/{пароли,Пароли}.*", "**/{пароли,Пароли}?(*).*",
].map((g) => `!${g}`).join(" ");

/** Больше стольких вариантов фигурные скобки не раскрываются: такой шаблон считается целящим в секреты. */
const GLOB_VARIANTS = 500;

/**
 * Шаблон поиска целит в файлы секретов: последнее звено, у которого «*» — пусто или любая буква, само такое имя
 * (`.env*`, `*.env`, `{.env,x}`, `*.pem`). `*.environment.ts` и `*.key.ts` — обычные файлы. Широкий шаблон (все файлы) в
 * секреты не целит, но находит и их: поиск по содержимому закрывает SECRET_EXCLUDE.
 */
export function secretGlob(glob: string): boolean {
  let list = [glob];
  for (;;) {
    const next = list.flatMap((g) => {
      const m = /\{([^{}]*)\}/.exec(g);
      return m ? m[1]!.split(",").map((x) => g.slice(0, m.index) + x + g.slice(m.index + m[0].length)) : [g];
    });
    if (next.length > GLOB_VARIANTS) return true;
    if (next.every((g, i) => g === list[i])) break;
    list = next;
  }
  return list
    .flatMap((g) => g.split(/[\s,]+/))
    .filter((g) => g && !g.startsWith("!"))
    .some((g) => {
      const last = g.replace(/[{}]/g, "").split(/[\\/]/).at(-1)!.replace(/\[[!^]?(.)[^\]]*\]/g, "$1").replace(/\?/g, "x");
      return ["", "x"].some((fill) => secretName(last.replace(/\*+/g, fill).replace(/(?<=.)\.$/, "")));
    });
}
