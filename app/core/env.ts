// Окружение дочерних процессов ядра. Два вида: Claude Code получает окружение ядра без ключей API и без переменных
// родительской сессии; сторонняя программа командной строки — только белый список.
import fs from "node:fs";
import path from "node:path";
import { paths } from "./paths.ts";

/**
 * Сколько агентов одного Workflow работает разом. У программы потолок — до 16, и опасны не они сами, а их команды: столько
 * сборок рядом съедают всю память. Четыре — правило владельца после аварии 11.12: тяжёлых не больше трёх-четырёх.
 */
export const WORKFLOW_AGENTS = 4;
const WORKFLOW_VAR = "CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS";

/** Окружение Claude Code: без переменных родительской сессии и без ключей API — только вход подпиской. Потолок Workflow — свой, меньший потолок владельца сильнее. */
export function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || k.startsWith("CLAUDE") || k.startsWith("JARVIS_") || k === "ANTHROPIC_API_KEY" || k === "ANTHROPIC_AUTH_TOKEN") continue;
    env[k] = v;
  }
  env[WORKFLOW_VAR] = String(lowest([process.env[WORKFLOW_VAR]]));
  return env;
}

/** Меньшее из своего потолка и названных владельцем; негодные значения не в счёт. */
const lowest = (own: unknown[]) => Math.min(WORKFLOW_AGENTS, ...own.map(Number).filter((n) => Number.isInteger(n) && n > 0));

/**
 * Потолок Workflow слоем настроек запуска (options.settings.env). Одного окружения процесса мало: блок env в settings.json
 * владельца или проекта программа накладывает поверх него, и 16 оттуда победило бы. Слой запуска сильнее этих файлов, а
 * остальные переменные из них остаются: программа сливает env по ключам (документация SDK; живьём сверено только 16 в окружении процесса, не в файле).
 */
export function workflowEnv(cwd: string, home = paths.home): Record<string, string> {
  const own = [path.join(home, ".claude", "settings.json"), path.join(cwd, ".claude", "settings.json"), path.join(cwd, ".claude", "settings.local.json")].map((f) => {
    try {
      return (JSON.parse(fs.readFileSync(f, "utf8")) as { env?: Record<string, unknown> } | null)?.env?.[WORKFLOW_VAR];
    } catch {
      return undefined; // файла нет или он битый: о нём скажет сама программа
    }
  });
  return { [WORKFLOW_VAR]: String(lowest([process.env[WORKFLOW_VAR], ...own])) };
}

/** Переменные окружения, с которыми запускается сторонняя программа. Белый список, а не вычитание. */
const CLI_ENV = [
  "SystemRoot", "windir", "ComSpec", "PATH", "PATHEXT", "TEMP", "TMP",
  "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "ProgramData", "USERNAME", "USERDOMAIN",
  // Где стоят программы и какая машина: без них у исполнителя не находятся MSBuild, node-gyp, Chrome, Gradle и Android SDK
  "SystemDrive", "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "CommonProgramFiles", "CommonProgramFiles(x86)", "CommonProgramW6432",
  "PUBLIC", "PROCESSOR_ARCHITECTURE", "NUMBER_OF_PROCESSORS", "JAVA_HOME", "ANDROID_HOME", "ANDROID_SDK_ROOT",
  // То же вне Windows
  "HOME", "USER", "SHELL", "LANG", "LC_ALL", "TMPDIR",
  "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "ALL_PROXY",
] as const;

/**
 * Окружение сторонней программы командной строки (консультант, движок исполнителя, git при сборке копии проекта):
 * системные пути, папки программ и SDK, профиль пользователя (там лежит вход программы) и прокси. JARVIS_*, CLAUDE*, ключи API и всё
 * остальное не уходит — в том числе GEMINI_API_KEY и ему подобные, с которыми программа ушла бы с подписки на платный ключ.
 */
export function cliEnv(src: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of CLI_ENV) {
    const v = src[name];
    if (v) env[name] = v;
  }
  return env;
}

/** Есть ли программа в PATH — так же, как её ищет командный процессор: каталоги по порядку, расширения из PATHEXT. */
export function onPath(name: string, env: Record<string, string>): boolean {
  const exts = process.platform === "win32" ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean) : [""];
  return (env.PATH ?? "")
    .split(path.delimiter)
    .filter(Boolean)
    .some((dir) =>
      exts.some((ext) => {
        try {
          return fs.statSync(path.join(dir, name + ext)).isFile();
        } catch {
          return false;
        }
      }),
    );
}
