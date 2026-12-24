// Что движок готовит на диске перед запуском программы: своя папка настроек с файлом хуков — и что он проверяет
// в папке проекта. Здесь же объяснено, почему именно так: на этом держится перехват действий до выполнения.
//
// Сверено живыми пробами 2026-11-25 и 2026-11-28 (agy 1.5.17–1.5.18, research/neon-engine/README.md):
// - <папка настроек>/config/hooks.json загружается в режиме acp; хук PreToolUse с ответом force_ask превращает вызов
//   в обычный запрос разрешения к клиенту — даже чтение файла проекта, о котором программа сама не спрашивает;
//   ответ deny закрывает вызов до запуска, и на одном вызове deny сильнее force_ask;
// - хук — постоянная команда без файла скрипта («node -e …»): модель не может переписать то, чего нет на диске,
//   а решать в хуке нечего — решает ядро;
// - упавший, не ответивший в срок и ответивший мусором хук вызов ПРОПУСКАЕТ (с 1.5.25, документация программы:
//   решение хука — только код 0 и разборный JSON). Поэтому хук вызывает node полным путём, а не по имени из PATH,
//   хук, который читает вход, сам печатает отказ на всё непонятное, а срок хука взят с запасом на загруженную машину;
// - SessionStart срабатывает не на создании сессии, а с первым запросом к модели: отметку движок проверяет на первом
//   вызове инструмента. На session/resume он не срабатывает вовсе: в продолженной сессии отметка не проверяется;
// - хук из папки проекта (.agents/hooks.json) выполняет свою команду сам, мимо запросов к клиенту, при каждом старте
//   сессии и на каждом вызове; глобальный хук ему не мешает. Поэтому такую папку движок молча не запускает. Программа
//   ищет её под четырьмя именами и в родительских папках до корня репозитория (документация программы).
import fs from "node:fs";
import path from "node:path";
import { badForEnvRef } from "../../antigravity/program.ts";
import { settingRoots } from "../../owned.ts";
import { AGENTS_NAMES, insideDir } from "../../paths.ts";
import { agentsSkills } from "../../skills.ts";
import { CLOSED_TOOLS } from "./translate.ts";

/** Файл-отметка «хук SessionStart сработал»: свежая отметка значит, что программа загрузила файл хуков движка. */
const MARK = "session.mark";

/** Срок хука, с: запуск node на загруженной машине идёт секундами, а не уложившийся хук программа считает согласием. */
const HOOK_WAIT_S = 60;
/** Через сколько хук, который читает вход, отказывает сам, мс. Меньше срока хука: дождаться срока — значит пропустить вызов. */
const GUARD_WAIT_MS = 5000;

/**
 * Строка хука: node ядра полным путём. Программа отдаёт её cmd.exe (на macOS и Linux — sh). cmd снимает первую и
 * последнюю кавычку строки, которая с кавычки начинается, поэтому перед путём стоит call.
 */
const node = (script: string, exe = process.execPath) => `${process.platform === "win32" ? `call "${exe}"` : `'${exe}'`} -e "${script}"`;

/** Почему путь к node ядра не поставить в строку хука, или null: такой хук не запустился бы, и вызовы шли бы мимо ядра. */
export function nodeProblem(exe = process.execPath): string | null {
  return (process.platform === "win32" ? /[%"]/ : /'/).test(exe) ? `в пути к node ядра (${exe}) есть кавычка или знак %: хук движка с таким путём не запустится` : null;
}

const say = (o: Record<string, string>) => node(`console.log(JSON.stringify(${JSON.stringify(o).replaceAll('"', "'")}))`);

/**
 * Хук на manage_task — управление фоновыми командами самой модели. «Спросить клиента» на этот инструмент программа
 * не исполняет (проба 2026-11-28), поэтому действие читает сам хук: список, состояние и снятие проходят, всё остальное —
 * отказ до выполнения. Главное из остального — send_input, ввод в уже идущую команду мимо ядра. Вход не разобрался до
 * конца ввода или не пришёл за GUARD_WAIT_MS — тоже отказ, напечатанный явно. Три безвредных действия получают явное
 * «можно» — единственное во всём файле: запросов к клиенту у них и без хука нет, отдавать хуку проекта тут нечего.
 */
const TASK_GUARD = node(
  `let s='',d=0;const say=(o)=>{if(d)return;d=1;process.stdout.write(JSON.stringify(o),()=>process.exit(0))};` +
    `const no=()=>say({decision:'deny',reason:'Closed by Jarvis: manage_task allows only list, status and kill'});` +
    `const f=()=>{let a;try{a=String(JSON.parse(s).toolCall.args.Action)}catch(e){return}['list','status','kill'].includes(a.toLowerCase())?say({decision:'allow'}):no()};` +
    `setTimeout(no,${GUARD_WAIT_MS});process.stdin.on('data',c=>{s+=c;f()}).on('end',()=>{f();no()}).on('error',no)`,
);

/**
 * Файл хуков движка. Порядок записей — часть защиты: сначала отказ на каждый закрытый инструмент (по записи на имя),
 * последней — «спросить клиента» на всё остальное, включая инструменты, которых сегодня нет. Ни одной записи,
 * которая разрешает: иначе решение досталось бы хуку из папки проекта.
 */
export function hooksFile(markFile: string): Record<string, unknown> {
  const entry = (matcher: string, command: string) => ({ matcher, hooks: [{ type: "command", command, timeout: HOOK_WAIT_S }] });
  const deny = say({ decision: "deny", reason: "Closed by Jarvis: this tool is not available to the worker" });
  const ask = say({ decision: "force_ask", reason: "Jarvis core decides" });
  const mark = node(`require('fs').writeFileSync('${markFile.replaceAll("\\", "/")}',String(Date.now()))`);
  return { jarvis: { SessionStart: [{ type: "command", command: mark, timeout: HOOK_WAIT_S }], PreToolUse: [...CLOSED_TOOLS.map((name) => entry(name, deny)), entry("manage_task", TASK_GUARD), entry("", ask)] } };
}

/**
 * Годится ли папка под настройки движка. Она лежит вне проекта и вне временной папки: запись в рабочую папку и в
 * %TEMP% программа делает без запроса, и модель переписала бы файл хуков молча. Путь попадает в команду хука
 * и в командную строку через переменную окружения, поэтому знаки, которые там что-то значат, — отказ.
 */
export function dirProblem(dir: string, cwd: string, tmp: string): string | null {
  if (!path.isAbsolute(dir)) return "папка настроек движка задана не полным путём";
  if (badForEnvRef(dir) || /['`$\r\n]/.test(dir)) return "в пути к папке настроек движка есть знак, который нельзя передать программе (кавычка, %, $)";
  if (insideDir(dir, tmp)) return "папка настроек движка лежит во временной папке: туда программа пишет без запроса";
  if (insideDir(dir, cwd) || insideDir(cwd, dir)) return "папка настроек движка пересекается с папкой проекта";
  return null;
}

/**
 * Положить файл хуков заново (подмена между запусками не переживает старт) и вернуть путь отметки SessionStart. roots —
 * места, где программа ищет скиллы сама (agentsSkills в core/skills.ts): домашняя папка, рабочая и её родители.
 */
export function prepareDir(dir: string, roots: readonly string[] = []): string {
  const mark = path.join(dir, MARK);
  fs.mkdirSync(path.join(dir, "config"), { recursive: true });
  fs.writeFileSync(path.join(dir, "config", "hooks.json"), JSON.stringify(hooksFile(mark), null, 2));
  spendOff(dir);
  hideSkills(path.join(dir, "config", "skills.json"), roots);
  return mark;
}

const record = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * Скиллы из общих папок агентов программа показывает модели сама, мимо выключателей владельца, и ведущему тоже. Набор даёт
 * ядро (core/skills.ts), поэтому её собственный список гасится описанным у программы способом: поле exclude файла
 * skills.json прячет названные скиллы во всех местах (antigravity.google/docs/customization-discovery). Шаблонов там нет,
 * нужны имена папок. Файл один на все сессии и перечитывается перед каждым ходом, поэтому имена только прибавляются:
 * иначе старт в одном проекте вернул бы скиллы идущей сессии другого.
 */
function hideSkills(file: string, roots: readonly string[]) {
  const found = roots.flatMap(agentsSkills).flatMap((dir) => {
    try {
      return fs.readdirSync(dir);
    } catch {
      return [];
    }
  });
  if (!found.length) return;
  patchJson(file, (c) => ({ ...c, exclude: [...new Set([...(Array.isArray(c.exclude) ? c.exclude.filter((x) => typeof x === "string") : []), ...found])].sort() }));
}

/**
 * Платные кредиты сверх подписки выключены в настройках своей папки двумя ключами: useG1Credits в
 * antigravity-cli/settings.json — документированный ключ программы, userSettings.useAiCredits в config/config.json —
 * там его хранит само приложение Antigravity.
 * ponytail: что программа эти ключи в своей папке исполняет, бесплатно не сверить — ни /usage, ни справка, ни ответ
 * session/new о кредитах не говорят. Сверить может только владелец по счёту Google.
 */
function spendOff(dir: string) {
  patchJson(path.join(dir, "config", "config.json"), (c) => ({ ...c, userSettings: { ...record(c.userSettings), useAiCredits: false } }));
  patchJson(path.join(dir, "antigravity-cli", "settings.json"), (c) => ({ ...c, useG1Credits: false }));
}

/** Поправить файл настроек программы: то, что она сохранила сама, остаётся как есть; файл, который не разобрать, заменяется. */
function patchJson(file: string, fix: (config: Record<string, unknown>) => Record<string, unknown>) {
  let config: Record<string, unknown> = {};
  try {
    config = record(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    // файла нет или он не JSON
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(fix(config), null, 2));
}

/** Сработал ли SessionStart у процесса, поднятого в since: отметка есть и не старше старта (с запасом на часы файловой системы). */
export function hookLoaded(mark: string, since: number): boolean {
  try {
    return fs.statSync(mark).mtimeMs >= since - 2000;
  } catch {
    return false;
  }
}

/** Что в такой папке выполняет команды само: хуки, MCP-серверы, плагины и их список. */
const AGENTS_FILES = ["hooks.json", "mcp_config.json", "plugins.json"];
const AGENTS_DIRS = ["plugins"];
const SHOWN = 6000;
/** Сколько байт настроек ядро готово помнить как разрешённые. Больше — разрешение не запоминается, каждый старт спрашивает заново. */
const REMEMBER_MAX = 1024 * 1024;

/** Все файлы папки с содержимым, по порядку имён. null — прочитать не удалось или есть ссылка: такое не запоминается. */
function folderBytes(dir: string, rel: string, out: string[]): boolean {
  for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!folderBytes(p, `${rel}/${e.name}`, out)) return false;
    } else if (e.isFile()) out.push(`${rel}/${e.name}\n${fs.readFileSync(p).toString("base64")}`);
    else return false;
  }
  return true;
}

/**
 * Настройки программы в папке проекта и выше до корня репозитория, которые запускают команды мимо ядра. null — таких нет.
 * text — что владелец видит на карточке: какие файлы и начало каждого. key — по чему ядро узнаёт уже разрешённые
 * настройки: полное содержимое каждого файла, включая файлы плагинов, а не то, что уместилось на карточке;
 * null — настройки слишком велики или не читаются целиком, такое разрешение не запоминается.
 */
export function projectAgents(cwd: string): { files: string[]; text: string; key: string | null } | null {
  const files: string[] = [];
  const parts: string[] = [];
  const whole: string[] = [];
  let complete = true;
  for (const root of settingRoots(cwd)) {
    for (const folder of AGENTS_NAMES) {
      const at = path.join(root, folder);
      if (!fs.existsSync(at)) continue;
      const label = path.relative(cwd, at).replaceAll("\\", "/");
      for (const name of AGENTS_FILES) {
        try {
          const body = fs.readFileSync(path.join(at, name), "utf8");
          files.push(`${label}/${name}`);
          parts.push(`# ${label}/${name}\n${body.length > SHOWN ? `${body.slice(0, SHOWN)}\n… (всего знаков: ${body.length})` : body}`);
          whole.push(`${label}/${name}\n${body}`);
        } catch {
          // файла нет
        }
      }
      for (const name of AGENTS_DIRS) {
        try {
          const list = fs.readdirSync(path.join(at, name));
          if (!list.length) continue;
          files.push(`${label}/${name}/`);
          parts.push(`# ${label}/${name}/\n${list.slice(0, 40).join("\n")}`);
          try {
            if (!folderBytes(path.join(at, name), `${label}/${name}`, whole)) complete = false;
          } catch {
            complete = false;
          }
        } catch {
          // папки нет
        }
      }
    }
  }
  if (!files.length) return null;
  const key = whole.join("\n\u0000\n");
  return { files, text: parts.join("\n\n"), key: complete && key.length <= REMEMBER_MAX ? key : null };
}
