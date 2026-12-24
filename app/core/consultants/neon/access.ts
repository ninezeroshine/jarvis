// Что агенту Neon можно читать. Настройки agy на один вызов (флаг --settings, на диск программы не сохраняются).
//
// Сверено живыми пробами 2026-11-22 на agy 1.5.14, временная папка с выдуманными секретами:
// - запрет сильнее разрешения и действует в любом режиме; режим plan — только приставка к запросу, а не запрет;
// - правило read_file с полным путём Windows (с буквой диска, любые слэши) закрывает файл, а с путём папки — всё
//   внутри неё; регистр букв и обходы через «..» и «.» правило не обманывают; скобки в пути не мешают;
// - шаблоны (**/.env*, *.pem) и путь без буквы диска НЕ работают: файл читается. Поэтому секреты проекта ядро
//   находит обходом папки само и закрывает каждый полным путём;
// - файл внутри папки из --add-dir читается без вопроса; файл вне неё в режиме без окна отклоняется и обрывает
//   ответ целиком — кроме временной папки: её agy читает свободно, поэтому она закрыта правилом;
// - из инструментов чтения у модели в этом режиме только чтение файла по пути: списка папки и поиска нет,
//   поэтому карту файлов проекта ядро кладёт в сообщение само.
//
// С 2026-11-22 папка проекта здесь — одноразовая копия без секретов (core/snapshot.ts): файлов .env и служебных
// папок в ней уже нет. Обход и запреты по именам остаются вторым слоем — на случай, если копия собрана с ошибкой.
// Копия лежит вне временной папки и вне папок данных: оба места закрыты правилом целиком (проба 2026-11-22:
// файл из ~/.jarvis/copies, подключённой через --add-dir, читается).
import fs from "node:fs";
import path from "node:path";
import type { ConsultProject } from "../../consult.ts";
import { paths } from "../../paths.ts";
import { secretName } from "../../secrets.ts";
import { CLOSED_DIRS } from "../../snapshot.ts";

export const SETTINGS_FILE = "deny.json";

export interface AgySettings {
  allowNonWorkspaceAccess: false;
  /** Платные кредиты сверх подписки: консультант работает с папкой ~/.gemini владельца, где они могут быть включены. */
  useG1Credits: false;
  permissions: { deny: string[] };
}

/** Без проекта: команды, файлы, адреса и MCP закрыты целиком. */
export function closedSettings(): AgySettings {
  return { allowNonWorkspaceAccess: false, useG1Credits: false, permissions: { deny: ["command(*)", "read_file(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"] } };
}

/** Папки и файлы в профиле пользователя, которые закрыты всегда: вход программ и ключи. */
const HOME_CLOSED = [".claude.json", ".gemini", ".codex", ".ssh", ".aws", ".azure", ".kube", ".docker", ".gnupg", ".config", ".npmrc", ".netrc", ".pypirc", ".git-credentials", ".gitconfig"];

/** Обход больше этого числа записей не доводится до конца: без полного обхода список запретов был бы дырявым. */
const MAX_ENTRIES = 40_000;
/** Сколько файлов попадает в карту для модели. */
const MAP_FILES = 400;

const rule = (p: string) => `read_file(${path.resolve(p)})`;

/** Места вне проекта, закрытые правилом: данные Jarvis с хранилищем ключей, вход Claude Code и agy, временная папка, данные программ. */
function outside(env: Record<string, string>): string[] {
  const home = env.USERPROFILE || paths.home;
  return [paths.data, paths.claudeDir, env.LOCALAPPDATA, env.APPDATA, env.TEMP, env.TMP, env.ProgramData, ...HOME_CLOSED.map((n) => path.join(home, n))].filter((p): p is string => !!p);
}

export interface ProjectAccess {
  settings: AgySettings;
  /** Файлы проекта, которые можно читать: пути от корня проекта, сначала верхние уровни. */
  map: string[];
  /** Сколько читаемых файлов в карту не поместилось. */
  more: number;
  /** Сколько файлов и папок проекта закрыто правилами. */
  closed: number;
}

/**
 * Настройки для чтения проекта: команды, запись, сеть и MCP закрыты; чтение закрыто для каждого файла секретов
 * и каждой служебной папки проекта (полным путём) и для мест вне проекта, где лежат ключи. Ссылки и соединения
 * закрыты: они могут вести наружу. Обход не дошёл до конца — проект читать нельзя.
 */
export function projectAccess(project: ConsultProject, env: Record<string, string>): ProjectAccess | { problem: string } {
  const root = path.resolve(project.dir);
  const closed: string[] = [];
  const map: string[] = [];
  let files = 0;
  let seen = 0;
  const queue = [root];
  for (let i = 0; i < queue.length; i++) {
    const dir = queue[i]!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      // папку не прочитать — и модели её читать незачем
      closed.push(dir);
      continue;
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const e of entries) {
      if (++seen > MAX_ENTRIES) return { problem: `В проекте «${project.name}» больше ${MAX_ENTRIES} файлов и папок вне сборочных: полный список запретов на секреты для такой папки не построить. Положи нужный код в context.` };
      const full = path.join(dir, e.name);
      const name = e.name.toLowerCase();
      if (e.isSymbolicLink()) closed.push(full);
      else if (e.isDirectory()) (CLOSED_DIRS.has(name) ? closed : queue).push(full);
      else if (!e.isFile() || secretName(name)) closed.push(full);
      else if (++files <= MAP_FILES) map.push(path.relative(root, full).replaceAll("\\", "/"));
    }
  }
  const deny = ["command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"];
  const had = new Set<string>();
  for (const p of [...outside(env), ...closed]) {
    const r = rule(p);
    if (had.has(r.toLowerCase())) continue;
    had.add(r.toLowerCase());
    deny.push(r);
  }
  return { settings: { allowNonWorkspaceAccess: false, useG1Credits: false, permissions: { deny } }, map, more: Math.max(0, files - MAP_FILES), closed: closed.length };
}
