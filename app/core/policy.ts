// Политика инструментов запуска: что делать с вызовом, который дошёл до ядра. Вход — сам вызов и факты о запуске,
// выход — вердикт: ответить сразу, спросить владельца карточкой, показать вопрос или план. Про процесс движка,
// ленту и ожидание клика политика не знает: вердикт исполняет Run (core/runner.ts).
// Здесь же правила, из которых вердикт собирается: секретные пути, хранилище ключей, жёсткий список и правила ядра
// (core/commands.ts), базовые политики Джарвиса и разведки.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { ACCESS, NORMAL_DEFAULT, type Access, type NormalBase } from "./access.ts";
import { isBrowserTool, UPLOAD_RULE, type BrowserVerdict } from "./browser.ts";
import {
  classifyCommand, projectCommand, CORE_RULE, coreOnly, DATA_PATH, DATA_RULE, DB_RULE, DELETE_RULE, deletionTargetsOf, DEPLOY_RULE, DPAPI_RULE, expandEnvDirs, GITHUB_RULE, HISTORY_RULE, MCP_KEYS_RULE,
  ownerReasons, paidMode, PUSH_RULE, runGrantTools, SSH_RULE, sshReadOnly, TAILSCALE_RULE, TOKEN_RULE, VAULT_RULE, type DeleteCtx, type Shell,
} from "./commands.ts";
import type { EngineGuard } from "./engines/types.ts";
import { deletionCheck, DROP_MAX, findLinks, linkAbove, repoRoots, SCAN_MS, trackedLinks } from "./owned.ts";
import { commandTemp } from "./run-temp.ts";
import { AGENTS_NAMES, insideDir, isJarvisCode, normPath, ownDisk, paths, placeKey } from "./paths.ts";
import { SECRET_EXCLUDE, secretGlob, secretName } from "./secrets.ts";
import { JARVIS_MCP } from "./mcp.ts";
import { skillRead } from "./skills.ts";

/**
 * Решение политики вида запуска: готовый ответ; карточка владельцу со своей подписью (onAllow — что сделать
 * после «Разрешить»); null — политике всё равно, действует общий порядок запуска.
 */
export type PolicyResult = PermissionResult | { card: { title: string; detail: string; rule: string; onAllow?: () => void } } | null;

/**
 * Имена правил, по которым политика кладёт карточку, — для записи о карточке в журнале запуска (поле rule) и подсчёта
 * в core/cardstats.ts. Только постоянные строки: хост, ключ, проект и путь в имя правила не попадают. У жёсткого списка
 * и правил ядра имя правила — их причины из core/commands.ts, через запятую, если сработало несколько.
 */
export const CARD_RULE = {
  /** Политике всё равно, а Claude Code по настройкам и режиму не разрешил сам: классификатор, режим или настройки. */
  mode: "режим запуска спросил",
  jarvisEdit: "правка Джарвиса вне agent/",
  raise: "повышение автономности Джарвиса",
  webSite: "новый сайт у Джарвиса",
  keyGrant: "выдача ключа",
  keyRevoke: "отзыв ключа",
  continueWorker: "продолжение исполнителя",
  readOutside: "чтение вне проекта",
  /** Чтение содержимого папки данных Jarvis (журналы запусков, настройки): список файлов идёт без карточки на любом уровне. */
  dataRead: "чтение папки данных Jarvis",
  /** Запись в папку настроек Claude Code (~/.claude), кроме файлов плана. */
  claudeSettings: "настройки Claude Code",
  /** Правка кода самого Jarvis ведущим: app/, docs/boundaries/, CLAUDE.md. */
  jarvisCode: "правка кода Jarvis",
  /** Инструмент MCP, о котором спросил режим запуска: письмо, пост, сообщение от имени владельца — опасное, а не рутина. */
  mcp: "инструмент MCP спросил",
  /** Будильник ведущего (core/alarms.ts) в режиме «спрашивать всё»: ход без владельца, как запуск исполнителя. */
  alarm: "будильник ведущего",
} as const;

/** Причина на карточке: вызов касается настроек программы-исполнителя. */
export const GUARD_RULE = "настройки программы-исполнителя";

/** Исход правила на уровне допуска: карточка владельцу, без вопроса (строкой в ленте) или отказ со словами. */
export type TierOut = "card" | "allow" | "deny";
const T = (normal: TierOut, auto: TierOut, turbo: TierOut): Record<Access, TierOut> => ({ normal, auto, turbo });
const DANGER = T("card", "card", "allow");
const FUSE = T("card", "card", "deny");
const ROUTINE = T("card", "allow", "allow");
const OWNER = T("card", "card", "card");

/**
 * Уровни допуска (решение владельца 12.12): правило → исход на уровнях Обычный, Авто, Турбо. Один источник для decide
 * и preGate. Обычный — карточка, как было; что Обычный пропускает сам (белый список, ssh на чтение, доверие владельца,
 * разрешения «до конца запуска»), решает прежний порядок в decide. Авто держит карточкой опасное и необратимое,
 * остальное пропускает строкой в ленте. Турбо пропускает всё, кроме предохранителей (FUSE): хранилище и токен, ядро
 * Jarvis и его настройки, настройки программ, связь Tailscale. Полномочия ведущих (ключи, автономность, модель, продолжение
 * исполнителя по режиму автономности) — карточка на любом уровне. Правило не из таблицы — карточка.
 */
export const TIERS: Record<string, Record<Access, TierOut>> = {
  [PUSH_RULE]: DANGER,
  [HISTORY_RULE]: DANGER,
  [DELETE_RULE]: DANGER,
  [DEPLOY_RULE]: DANGER,
  [GITHUB_RULE]: DANGER,
  [SSH_RULE]: DANGER,
  [DB_RULE]: DANGER,
  [UPLOAD_RULE]: DANGER,
  [CORE_RULE]: FUSE,
  [VAULT_RULE]: FUSE,
  [TOKEN_RULE]: FUSE,
  [MCP_KEYS_RULE]: FUSE,
  [DATA_RULE]: FUSE,
  [DPAPI_RULE]: FUSE,
  [TAILSCALE_RULE]: FUSE,
  [CARD_RULE.claudeSettings]: FUSE,
  [CARD_RULE.jarvisCode]: FUSE,
  [CARD_RULE.mode]: ROUTINE,
  [CARD_RULE.mcp]: DANGER,
  [CARD_RULE.readOutside]: ROUTINE,
  [CARD_RULE.dataRead]: ROUTINE,
  [CARD_RULE.jarvisEdit]: ROUTINE,
  [CARD_RULE.webSite]: ROUTINE,
  [CARD_RULE.raise]: OWNER,
  [CARD_RULE.keyGrant]: OWNER,
  [CARD_RULE.keyRevoke]: OWNER,
  [CARD_RULE.continueWorker]: OWNER,
  [CARD_RULE.alarm]: OWNER,
  [GUARD_RULE]: FUSE,
};

/**
 * Карточки, которые разрешает только домашний компьютер: выдача и отзыв ключа и всё, чем агент дошёл бы до хранилища
 * сам (файлы и токены, домашний API, папка данных) или открыл бы панель в интернет без входа (Tailscale). Отклонить
 * издалека можно (docs/boundaries/remote.md).
 */
const HOME_RULES: readonly string[] = [CARD_RULE.keyGrant, CARD_RULE.keyRevoke, VAULT_RULE, TOKEN_RULE, MCP_KEYS_RULE, DPAPI_RULE, CORE_RULE, DATA_RULE, TAILSCALE_RULE];
/**
 * Издалека — с отпечатком на эту самую карточку: остальные предохранители (настройки программ, код самого Jarvis) и то,
 * что в настройках просит отпечаток: повышение автономности и новый сайт.
 */
const PROOF_RULES: readonly string[] = [CARD_RULE.raise, CARD_RULE.webSite, ...Object.keys(TIERS).filter((r) => TIERS[r] === FUSE && !HOME_RULES.includes(r))];
/**
 * Как карточку разрешают издалека: home — никак, proof — отпечатком или Face ID, open — как дома.
 * rules — как на карточке: одно правило или несколько через запятую, решает самое строгое.
 */
export const awayAllow = (rules: string): "home" | "proof" | "open" => (HOME_RULES.some((r) => rules.includes(r)) ? "home" : PROOF_RULES.some((r) => rules.includes(r)) ? "proof" : "open");

const WORST: readonly TierOut[] = ["allow", "card", "deny"];
/** Исход правил вызова (через запятую, как в заголовке карточки) на уровне: самый строгий. */
export function tierOf(rules: string, access: Access): TierOut {
  let out: TierOut = "allow";
  for (const r of rules.split(", ")) {
    const o = TIERS[r]?.[access] ?? "card";
    if (WORST.indexOf(o) > WORST.indexOf(out)) out = o;
  }
  return out;
}

/** Уровень, по которому судится вызов: роли без правок и режим плана — всегда Обычный. Нет поля — Обычный. */
export function levelOf(f: Pick<PolicyFacts, "access" | "role" | "mode">): Access {
  return f.role === "inspect" || f.role === "plan" || f.mode === "plan" ? "normal" : (f.access ?? "normal");
}
const baseOf = (f: Pick<PolicyFacts, "normal">): NormalBase => f.normal ?? NORMAL_DEFAULT;
/** Белый список команд, чтение сервера и своё чтение без клика: на Обычном — по прежней настройке владельца, выше — всегда. */
const autoOn = (f: PolicyFacts) => levelOf(f) !== "normal" || baseOf(f).autoApprove;

/** Строка ленты о вызове, который уровень пропустил без вопроса: «Турбо · без вопроса · публикация наружу (git push)». */
function levelLine(level: Access, rule: string, command: string): AutoLine {
  return { command, label: `${ACCESS[level].label} · без вопроса · ${rule}`, by: level, rule };
}

/** Отказ предохранителя: модель читает его в ответе инструмента и идёт дальше. */
export function fuseDeny(rules: string): string {
  const r = rules.split(", ");
  if (r.some((x) => x === VAULT_RULE || x === TOKEN_RULE || x === MCP_KEYS_RULE || x === DPAPI_RULE))
    return "Ядро Jarvis: значения ключей из хранилища и настроек MCP и токен подписки исполнителю не читаются ни на каком уровне допуска — запрос отклонён без вопроса владельцу. Нужен ключ — напиши в отчёте, какой и зачем: выдаёт его владелец.";
  if (r.some((x) => x === CORE_RULE || x === DATA_RULE || x === CARD_RULE.claudeSettings || x === GUARD_RULE))
    return "Ядро Jarvis: обращение к ядру, запись в его папку данных и в настройки Claude Code или программы-исполнителя закрыты — уровень допуска и настройки Jarvis меняет только владелец в панели. Запрос отклонён без вопроса; продолжай работу без этого шага и назови его в отчёте. Своё ядро на проверку поднимай с JARVIS_PORT (не порт ядра), LOCALAPPDATA и JARVIS_MEMORY в той же команде, обе папки — временные.";
  if (r.includes(TAILSCALE_RULE)) return "Ядро Jarvis: связью Tailscale на этом компьютере управляет только владелец — одна команда открыла бы его программы в интернет. Запрос отклонён без вопроса; нужна такая команда — напиши её в отчёте. Посмотреть состояние можно: tailscale status, tailscale funnel status.";
  if (r.includes(CARD_RULE.jarvisCode)) return "Ядро Jarvis: код самого Jarvis (app/, docs/boundaries/, CLAUDE.md) ведущий в Турбо не правит — это делает исполнитель на отдельной ветке. Предложи правку через propose_self_upgrade или dispatch_worker в проекте Jarvis.";
  return `Ядро Jarvis: действие закрыто (${rules}).`;
}

/** Отказ на любом уровне на удаление, цель которого ядро не раскрыло: ссылки в ней предохранитель бы не увидел. */
export const UNRESOLVED_DELETE =
  "Ядро Jarvis: что удаляет эта команда, разобрать не удалось (цикл, find -delete, подстановка, cmd /c, Join-Path или относительный путь без cd, в том числе у git worktree remove), а перед удалением ядро снимает ссылки на папки. Назови цель абсолютным путём (rm -rf \"/c/…\", Remove-Item -Recurse -Force \"C:\\…\", git worktree remove \"C:/…\") или поставь «cd <абсолютный путь> &&» перед удалением и повтори.";

/** Отказ на удаление сквозь папку-ссылку: снять её нельзя, не задев путь, а удаление стёрло бы живую папку за ней. */
export const viaLinkDeny = (target: string, via: string) =>
  `Ядро Jarvis: путь ${target} идёт сквозь ссылку на папку ${via} — удаление стёрло бы живую папку, на которую она указывает, поэтому оно не выполнено. Если нужна сама ссылка, удали её отдельно (cmd //c rmdir "<ссылка>", без /s); содержимое живой папки удаляй по её настоящему пути, если это действительно нужно.`;

/** Отказ на удаление папки, которую предохранитель не успел обойти: ссылок внутри он бы не увидел. */
export const overDeny = (target: string) =>
  `Ядро Jarvis: в ${target} больше ${DROP_MAX} записей или обход дольше ${SCAN_MS / 1000} с — проверить ссылки на папки внутри не удалось, удаление не выполнено. Удали по частям (по подпапкам) или назови цель точнее.`;

/** Отказ на `git rm`, когда git не назвал файлы под учётом: сквозь какие ссылки пойдёт удаление, неизвестно. */
export const untrackedDeny = (target: string) =>
  `Ядро Jarvis: git не ответил, какие файлы в ${target} под учётом, — проверить ссылки на папки не удалось, git rm не выполнен. Проверь «git ls-files» в этой папке и повтори или назови файлы по одному.`;

/**
 * Предохранитель удаления для команды исполнителя (на любом уровне допуска): что ядро должно сделать с рекурсивным
 * удалением и `git worktree remove` до любого правила. deny — отказ со словами: цель не раскрылась (UNRESOLVED_DELETE),
 * путь идёт сквозь папку-ссылку или папка слишком велика для обхода. targets — удаление пойдёт только через ядро: в этих
 * целях есть ссылки (или цель сама ссылка), их снимет Run перед удалением; у `git rm` это сами ссылки на месте папок под
 * учётом (trackedLinks), остальные ему не мешают. null — удаления нет или ссылок нет, решают правила.
 * Обход папки один на решение: кэш в core/owned.ts.
 */
export function deletionFuse(c: ToolCall): { deny: string } | { targets: string[] } | null {
  if ((c.name !== "Bash" && c.name !== "PowerShell") || typeof c.input.command !== "string") return null;
  const d = deletionTargetsOf(c.input.command, c.name === "PowerShell" ? "powershell" : "bash", fs.existsSync, listDir);
  if (!d) return null;
  if (d.unresolved) return { deny: UNRESOLVED_DELETE };
  const linked: string[] = [];
  // Если запуск поднял Git Bash первым, /tmp у него — своя папка: то же имя там сверяется тоже
  const own = commandTemp.getStore();
  const twins = own && c.input.command.includes("/tmp") ? d.targets.filter((t) => insideDir(t, os.tmpdir()) && !insideDir(t, own)).map((t) => path.join(own, path.relative(os.tmpdir(), t))) : [];
  for (const t of [...d.targets, ...twins.filter((t) => fs.existsSync(t))]) {
    const l = findLinks(t);
    if (l.via) return { deny: viaLinkDeny(t, l.via) };
    if (l.over) return { deny: overDeny(t) };
    if (l.links.length) linked.push(t);
  }
  for (const t of d.tracked) {
    const via = linkAbove(t);
    if (via) return { deny: viaLinkDeny(t, via) };
    const links = trackedLinks(t);
    if (!links) return { deny: untrackedDeny(t) };
    linked.push(...links);
  }
  return linked.length ? { targets: linked } : null;
}

/**
 * Категории рутины: действия, которые владелец по журналу карточек разрешает всегда (разбор 24.11–08.12: 416 из 423
 * карточек разрешены, отказов нет), но которые не «ложные» — без владельца их не пропустить. Первая карточка категории
 * в запуске несёт «Разрешить до конца этого запуска», дальше такие действия идут без карточки со строкой в журнале.
 * На Обычном «серверы» идут без карточки и по прежнему доверию владельца (NormalBase.servers). Категория срабатывает,
 * только когда правило у вызова одно: рядом с любым правилом жёсткого списка (push, удаление чужого, ядро) — карточка
 * без такой кнопки. tool — ключ разрешения в RunCards.grants и подпись на странице запуска.
 */
export interface Category {
  rule: string;
  tool: string;
  /** Что разрешается, словами: «действия на серверах». */
  what: string;
}
export const CATEGORIES = {
  servers: { rule: SSH_RULE, tool: "серверы", what: "действия на серверах (ssh, scp, rsync)" },
  readOutside: { rule: CARD_RULE.readOutside, tool: "чтение вне проекта", what: "чтение файлов вне папки проекта" },
} as const satisfies Record<string, Category>;
const CATEGORY_LIST: readonly Category[] = Object.values(CATEGORIES);
/** Категория по правилу, если правило у вызова одно и оно — категория рутины. */
export const categoryOf = (why: string): Category | undefined => CATEGORY_LIST.find((k) => k.rule === why);

/** Разрешение владельца «до конца запуска»: правило (деплой, загрузка файлов) и к чему оно привязано — программа деплоя или сайт. */
export interface Grant {
  rule: string;
  tool: string;
}

export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  /** Claude Code в режиме auto не смог проверить этот вызов (autoModeUnchecked) и отдал его решать ядру. */
  unchecked?: true;
}

/** Что политика знает о запуске. Только факты и вопросы к его состоянию: ни процесса, ни ленты. */
export interface PolicyFacts {
  kind: "jarvis" | "worker";
  role: "inspect" | "plan" | "work" | null;
  mode: "plan" | "default" | "acceptEdits" | "auto";
  cwd: string;
  /** Папки скиллов, включённых этому запуску (core/skills.ts): чтение внутри них — без карточки. Нет поля — таких нет. */
  skills?: readonly string[];
  /** Политика вида запуска (Джарвис в панели, разведка). Нет — у Джарвиса действует базовая, у исполнителя общий порядок. */
  toolPolicy?: (name: string, input: Record<string, unknown>) => PolicyResult;
  /** Уровень допуска вкладки, из которой идёт запуск (core/access.ts): читается на каждый вызов. Нет поля — Обычный. */
  access?: Access;
  /** Что Обычный пропускает сам — прежние настройки владельца (NormalBase). Нет поля — по умолчанию. */
  normal?: NormalBase;
  /** План этого запуска принимается без клика, запуск остаётся в режиме plan. */
  planAuto: boolean;
  /** На карточке деплоя и загрузки есть «Разрешить до конца этого запуска». */
  runGrants: boolean;
  /** Запуску дан лист опроса ядра (инструмент survey сервера owner в его настройках запуска). */
  ownerServer: boolean;
  /** Запуску дан инструмент сообщения о проблеме среды (report_problem того же сервера). Нет поля — не дан. */
  ownerProblem?: boolean;
  /** Запуску дан будильник для себя (wake_me того же сервера). Нет поля — не дан. */
  ownerWake?: boolean;
  /** Показ файлов владельцу (show_files) дало само ядро. */
  ownerFiles?: boolean;
  ownerJob?: boolean;
  /** Действующие разрешения владельца «до конца запуска». */
  grants: readonly Grant[];
  /** Субагенты этого запуска — адресаты SendMessage: имена, которые дал им исполнитель, и id от программы. После перезапуска ядра имён нет, id остаются. */
  ownAgents?: readonly string[];
  /** Вердикт на вызов браузера по состоянию запуска (вкладки, выключатель). */
  browser: (name: string, input: Record<string, unknown>) => BrowserVerdict;
  /**
   * Программа запуска (core/engines). classifier: false — своего второго слоя одобрения у неё нет, и каждый вызов
   * приходит в ядро: то, что у Claude Code решает он сам (чтение и правки в проекте, обычные команды в режиме auto),
   * здесь решает политика. guard — настройки самой программы, которые её исполнитель не трогает без клика владельца.
   * Нет поля — программа с классификатором.
   */
  engine?: { classifier: boolean; guard?: EngineGuard; quiet?: (name: string, input: Record<string, unknown>) => boolean };
  /** Ход-отчёт после остановки на пределе шагов (wrapPrompt в core/runner.ts): любой вызов инструмента — отказ. */
  wrapUp?: boolean;
  /**
   * Консультант старшей модели у исполнителя (RunConsult в core/runner.ts). call — вызов идёт к модели выше рабочего
   * уровня (консультант ядра, Agent с такой моделью, субагент на такой модели); refusal — почему консультация сейчас
   * закрыта (потолок, выключено, лимит старшей модели) или null. Нет поля — у запуска консультанта нет.
   */
  consult?: { call: (name: string, input: Record<string, unknown>) => boolean; refusal: () => string | null };
}

/**
 * Инструменты Claude Code, которые действуют на claude.ai от имени владельца: страницы (Artifact и его семья), облачные
 * агенты (RemoteTrigger), облачные проекты, плагины. by — поле с названием действия, reads — действия, которые только
 * смотрят. Действие, которого здесь нет, считается изменением: новое слово в новой версии Claude Code придёт карточкой.
 */
const CLOUD_TOOLS: { name: RegExp; by?: string; reads?: readonly string[]; title: string }[] = [
  { name: /^Artifact/, by: "action", reads: ["list", "read", "get", "list_types", "status", "list_assets", "read_asset"], title: "Страница на claude.ai" },
  { name: /^RemoteTrigger$/, by: "action", reads: ["list", "get", "list_runs", "get_run_log"], title: "Облачный агент на claude.ai" },
  { name: /^Projects$/, by: "method", reads: ["project_info", "project_read", "project_search", "project_memory_list", "project_memory_read"], title: "Проект на claude.ai" },
  { name: /^SendToProject$/, title: "Проект на claude.ai" },
  { name: /^SavePlugin$/, title: "Плагин в твоём аккаунте claude.ai" },
];

/** Действие на claude.ai: change — меняет что-то снаружи, false — только чтение. null — инструмент не из этого списка. */
export function cloudCall(name: string, input: Record<string, unknown>): { change: boolean; title: string } | null {
  const t = CLOUD_TOOLS.find((x) => x.name.test(name));
  if (!t) return null;
  const act = t.by && typeof input[t.by] === "string" ? (input[t.by] as string) : "";
  // Artifact без action — публикация: так он описан у Claude Code
  return { change: !t.reads?.includes(act), title: `${t.title}: ${act || (t.by ? "публикация" : "отправка")}` };
}

/**
 * Таймеры и пуш Claude Code у исполнителя: таймер живёт в памяти процесса, а процесс ядро закрывает после простоя, и
 * отчёт уходит раньше; пуш без терминала и Remote Control не доходит никуда (проба 2026-12-25, Claude Code 2.1.357).
 * Отказ со словами вместо «поставлено», которое ничего не сделает. null — вызов не про это.
 */
export function lostCall(name: string, input: Record<string, unknown>, f: Pick<PolicyFacts, "kind" | "ownerWake">): string | null {
  if (f.kind !== "worker") return null;
  if (name === "PushNotification")
    return "Ядро Jarvis: уведомление Claude Code отсюда до владельца не доходит — терминала у запуска нет. О конце хода, карточке и вопросе владельцу сообщает сама панель; важное напиши в ответе.";
  if (name !== "CronCreate" && (name !== "ScheduleWakeup" || input.stop === true)) return null;
  return `Ядро Jarvis: таймер Claude Code здесь не сработает — он живёт в процессе, а процесс после конца хода закрывается. ${
    f.ownerWake
      ? "Чтобы проснуться позже, поставь будильник ядра: mcp__owner__wake_me (сам исполнитель, не субагент)."
      : "Будильника у этой сессии нет: дождись фоновой команды в этом же ходе или напиши владельцу, когда вернуться."
  }`;
}

/** Отказ на вызов в ходе-отчёте: ядро ждёт текста «что сделано, что осталось», а не новой работы. */
export const WRAP_DENY = "Ядро Jarvis: ход остановлен на пределе шагов, инструменты закрыты. Напиши отчёт текстом по тому, что уже видел: что сделано, что осталось.";

/** Строка журнала запуска о вызове, который прошёл без карточки. grant — по какому разрешению «до конца запуска». */
export interface AutoLine {
  command: string;
  label: string;
  grant?: string;
  /** Уровень допуска, который пропустил вызов без вопроса, и правило, по которому была бы карточка: такие строки видны в ленте. */
  by?: Access;
  rule?: string;
}

/** Что Run делает с вызовом. */
export type Verdict =
  // ответить сразу; line — оставить строку в журнале запуска
  | { do: "answer"; result: PermissionResult; line?: AutoLine }
  // карточка «Разрешить / Отказать»; grant — что с неё можно разрешить до конца запуска (grantWhat — словами, у категорий
  // рутины); rule — по какому правилу (CARD_RULE или причины жёсткого списка), только для журнала: на решение не влияет
  | { do: "card"; title: string; detail: string; rule: string; grant?: Grant[]; grantWhat?: string; hint?: string; onAllow?: () => void }
  // вопрос владельцу с вариантами (AskUserQuestion)
  | { do: "ask"; questions: unknown[] }
  // план: accepted — принят без клика, запуск остаётся в режиме plan; иначе ждёт утверждения
  | { do: "plan"; plan: string; accepted: boolean };

const granted = (f: PolicyFacts, g: Grant) => f.grants.some((x) => x.rule === g.rule && x.tool === g.tool);
const allow = (input: Record<string, unknown>, line?: AutoLine): Verdict => ({ do: "answer", result: { behavior: "allow", updatedInput: input }, ...(line ? { line } : {}) });
const deny = (message: string): Verdict => ({ do: "answer", result: { behavior: "deny", message } });

/**
 * Лист опроса исполнителя: встроенный сервер ядра owner (core/control.ts, ownerServer). Вход — вопросы владельцу, ничего
 * не открывает и не выполняет; лист кладёт и проверяет само ядро.
 */
export const OWNER_SURVEY = "mcp__owner__survey";

/**
 * Вызов листа опроса, который этому запуску дало само ядро. Сервер проекта с тем же именем приходит из .mcp.json,
 * а не из настроек запуска: его вызовы идут по общим правилам.
 */
export function ownSheet(name: string, f: Pick<PolicyFacts, "kind" | "ownerServer">): boolean {
  return name === OWNER_SURVEY && f.kind === "worker" && f.ownerServer;
}

/**
 * Сообщение исполнителя о проблеме среды: тот же сервер ядра owner (core/control.ts, reportProblem). Ничего не открывает
 * и не выполняет: ядро кладёт заметку ведущему и, если проблема блокирует задачу, пункт «Жду» владельцу.
 */
export const OWNER_PROBLEM = "mcp__owner__report_problem";

/**
 * Вызов сообщения о проблеме, который этому запуску дало само ядро: идёт без карточки в любой роли и режиме, в том
 * числе разведке и плану без владельца. Сервер проекта с тем же именем — по общим правилам, как у листа.
 */
export function ownProblem(name: string, f: Pick<PolicyFacts, "kind" | "ownerProblem">): boolean {
  return name === OWNER_PROBLEM && f.kind === "worker" && !!f.ownerProblem;
}

/**
 * Будильник исполнителя для себя: тот же сервер ядра owner (core/tools/worker.ts). Ничего не открывает и не выполняет:
 * запись в alarms.json ядра и через срок — сообщение ядра этому же исполнителю.
 */
export const OWNER_WAKE = "mcp__owner__wake_me";

/** Вызов будильника, который этому запуску дало само ядро: без карточки в любой роли; сервер проекта с тем же именем — по общим правилам. */
export function ownWake(name: string, f: Pick<PolicyFacts, "kind" | "ownerWake">): boolean {
  return name === OWNER_WAKE && f.kind === "worker" && !!f.ownerWake;
}

/**
 * Показ файлов владельцу: тот же сервер ядра owner (core/tools/files.ts). Файл не читается моделью и никуда не уходит —
 * в ленте запуска появляется карточка; секреты и служебные места закрывает сам инструмент (Viewer.toShow).
 */
export const OWNER_FILES = "mcp__owner__show_files";

/** Показ файлов, который этому запуску дало само ядро: без карточки в любой роли; сервер проекта с тем же именем — по общим правилам. */
export function ownFiles(name: string, f: Pick<PolicyFacts, "kind" | "ownerFiles">): boolean {
  return name === OWNER_FILES && f.kind === "worker" && !!f.ownerFiles;
}

/** Ответ исполнителю роли «план» на ExitPlanMode: план принят, режим plan остаётся. */
export const PLAN_ACCEPTED =
  "План принят: его прочитает Джарвис, владелец увидит план в ленте запуска. Режим плана остаётся, ExitPlanMode не повторяй и правок не начинай — " +
  "реализацию по плану запустят отдельным исполнителем. Заверши ход итоговым отчётом: где лежит файл плана и краткое содержание плана.";

/**
 * Программы деплоя, которые с карточки этой команды можно разрешить до конца запуска, или null. Только исполнитель
 * с правками (runGrants) и не в режиме plan; только команда оболочки, которую правило деплоя покрывает целиком.
 */
function grantTools(c: ToolCall, f: PolicyFacts): string[] | null {
  if (f.kind !== "worker" || !f.runGrants || f.mode === "plan") return null;
  if ((c.name !== "Bash" && c.name !== "PowerShell") || typeof c.input.command !== "string") return null;
  return runGrantTools(c.input.command, f.cwd, c.name === "PowerShell" ? "powershell" : "bash", deleteCtx(f));
}

function paidCommand({ name, input }: ToolCall): string | null {
  if (name === "Skill" && /^(?:.*:)?\/?code-review\s+ultra\b/i.test([input.skill, input.args].join(" ").trim())) return "Платная проверка Claude закрыта для агентов.";
  if (["Write", "Edit", "MultiEdit", "NotebookEdit"].includes(name)) {
    const file = path.normalize(String(input.file_path ?? input.path ?? input.notebook_path ?? "")).replace(/\\/g, "/").toLowerCase();
    const value = inputStrings(input).join("\n");
    if (/(?:^|\/)\.claude\/settings(?:\.local)?\.json$/.test(file) && /fastMode\b/i.test(value)) return "Платный режим Claude закрыт для агентов.";
    if (/(?:^|\/)\.codex\/config\.toml$/.test(file) && /service_tier|(?:ultra)?fast_mode/i.test(value)) return "Быстрые тарифы Codex включает только владелец.";
    if (/antigravity.*(?:settings|config)\.json$/.test(file) && /use(?:G1|Ai)Credits/i.test(value)) return "Расход кредитов Google закрыт для агентов.";
  }
  if (typeof input.command !== "string") return null;
  if (name === "Bash" || name === "Monitor") return paidMode(input.command, "bash");
  if (name === "PowerShell" || name === "CodexCommand") return paidMode(input.command, "powershell");
  return null;
}

/**
 * Перехват до инструмента (PreToolUse), когда движок его поддерживает: что отправить на решение ядра, что закрыть сразу.
 * Исполнитель: вызов из жёсткого списка и правил ядра идёт на запрос разрешения, даже когда режим одобрил бы его сам.
 * Браузер (любой вид запуска): отказ — сразу, новый сайт и отправка файла — на карточку, остальное решает режим.
 * sub — вызов изнутри субагента: то, что у исполнителя ждёт клика владельца, субагенту закрыто отказом.
 * null — перехвату нечего сказать.
 */
export function preGate(call: ToolCall, f: PolicyFacts, sub: boolean): { decision: "ask" | "deny"; reason: string } | null {
  const paid = paidCommand(call);
  if (paid) return { decision: "deny", reason: paid };
  const c = plainPaths(call);
  const card = (what: string) =>
    sub
      ? { decision: "deny" as const, reason: `Внутри субагента это действие закрыто (${what}). Верни его исполнителю в отчёте: он выполнит его сам, после клика владельца.` }
      : { decision: "ask" as const, reason: `Только после клика владельца: ${what}` };
  // Ход-отчёт: отказ раньше любого правила, и без карточки — владельцу кликать здесь нечего
  if (f.wrapUp) return { decision: "deny", reason: WRAP_DENY };
  if (isBrowserTool(c.name)) {
    const v = f.browser(c.name, c.input);
    return v.kind === "deny" ? { decision: "deny", reason: v.message } : v.kind === "card" ? card(v.title) : null;
  }
  // Лист опроса — вопрос владельцу, как карточка: субагенту закрыт тем же правилом, ответы ушли бы исполнителю, а не ему.
  // Текст вопросов правилами ядра не ищется — только у листа, который дало ядро (сервер проекта с тем же именем — по общим правилам)
  if (ownSheet(c.name, f)) return sub ? { decision: "deny", reason: "Лист вопросов владельцу открывает только сам исполнитель. Верни вопросы исполнителю в отчёте субагента." } : null;
  // Сообщение о проблеме среды — тем же порядком: от самого исполнителя без карточки (текст правилами ядра не ищется: в нём
  // по делу бывают имена ключей и адреса), субагенту закрыто — счёт сообщений и пункт «Жду» ведутся на запуск
  if (ownProblem(c.name, f)) return sub ? { decision: "deny", reason: "О проблеме среды сообщает сам исполнитель. Верни её исполнителю в отчёте субагента." } : null;
  // Будильник будит исполнителя, а не субагента: субагенту закрыт
  if (c.name === "mcp__owner__job" && f.ownerJob) return sub ? { decision: "deny", reason: "Итог передаёт основной исполнитель." } : null;
  if (ownWake(c.name, f)) return sub ? { decision: "deny", reason: "Будильник для себя ставит сам исполнитель. Верни ему в отчёте субагента, чего ждать." } : null;
  // Файлы владельцу показывает исполнитель: карточка встаёт к его ответу и отчёту, а субагент их не пишет
  if (ownFiles(c.name, f)) return sub ? { decision: "deny", reason: "Файлы владельцу показывает сам исполнитель. Верни ему в отчёте субагента полные пути." } : null;
  // Консультация старшей модели (решение владельца 06.12): в пределах потолка на запуск и ниже порога её лимита — без
  // карточки; иначе отказ со словами, и работа идёт дальше на рабочей модели. Зов из субагента — отказ: консультацию
  // просит сам исполнитель, иначе счёт ушёл бы мимо него.
  if (f.consult?.call(c.name, c.input)) {
    if (sub) return { decision: "deny", reason: "Ядро Jarvis: консультанта старшей модели зовёт только сам исполнитель, не субагент. Верни вопрос исполнителю в отчёте субагента." };
    const no = f.consult.refusal();
    if (no) return { decision: "deny", reason: no };
  }
  if (f.kind !== "worker") return null;
  const lost = lostCall(c.name, c.input, f);
  if (lost) return { decision: "deny", reason: lost };
  // Предохранитель удаления — раньше правил: нераскрытая цель, путь сквозь ссылку и слишком большая папка — отказ на любом уровне
  const fuse = deletionFuse(c);
  if (fuse && "deny" in fuse) return { decision: "deny", reason: fuse.deny };
  const why = ownerGateReason(c.name, c.input, deleteCtx(f));
  if (why) {
    // Уровень допуска: предохранитель — отказ сразу; то, что уровень пропустит, идёт на решение ядра и у субагента
    // (decide ответит «можно» строкой в ленте); карточка — как раньше
    const out = tierOf(why, levelOf(f));
    if (out === "deny") return { decision: "deny", reason: fuseDeny(why) };
    if (out === "allow") return { decision: "ask", reason: `Ядро Jarvis решает по уровню допуска: ${why}` };
    return card(why);
  }
  // Предохранитель ссылок (на любом уровне): удаление, в цели которого есть ссылка на папку или которое удаляет саму
  // ссылку, идёт на решение ядра — ссылки снимаются перед ним (RunCards.decideTool), даже когда режим пропустил бы его сам
  if (fuse) return { decision: "ask", reason: "Ядро Jarvis снимет ссылки на папки перед этим удалением" };
  return null;
}

/** Удаление, которое ядро не пропустит мимо себя: в цели есть ссылка, цель сама ссылка или предохранитель откажет. */
export function linkedDeletion(c: ToolCall): boolean {
  return deletionFuse(c) !== null;
}

const listDir = (dir: string): string[] => {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
};

/**
 * Удаление своих путей сверяется с диском (core/owned.ts). Своё шире на Авто и Турбо — любая рабочая копия git (было
 * доверием «удаление в папках проектов»); на Обычном — по прежней настройке владельца.
 */
function deleteCtx(f: PolicyFacts): DeleteCtx {
  const anyRepo = levelOf(f) !== "normal" || baseOf(f).projectDeletes;
  return { owns: deletionCheck(f.cwd, anyRepo), exists: (p) => fs.existsSync(p), list: listDir, cwd: f.cwd };
}

/** Строка журнала о вызове, который прошёл по прежнему доверию владельца на Обычном (NormalBase.servers). */
export const TRUSTED_LABEL = "доверено владельцем";
/** Строка журнала о вызове, который прошёл по разрешению «до конца запуска». */
export const RUN_GRANT_LABEL = "разрешено на запуск";

/**
 * Путь файлового инструмента обычной записью. От «~» — полным: программа может раскрыть его сама, а правила путей сочли бы
 * «~/.claude» папкой внутри проекта и пропустили бы поиск по ней. Сетевой путь к своему диску — буквой диска (ownDisk).
 */
function plainPaths(c: ToolCall): ToolCall {
  if (!FILE_TOOLS.has(c.name)) return c;
  const plain = (p: string) => (/^~(?=[\\/]|$)/.test(p) ? path.join(paths.home, p.slice(1)) : ownDisk(p));
  const other = ["file_path", "notebook_path", "path"].flatMap((k) => {
    const v = c.input[k];
    return typeof v === "string" && plain(v) !== v ? [[k, plain(v)] as const] : [];
  });
  return other.length ? { ...c, input: { ...c.input, ...Object.fromEntries(other) } } : c;
}

/** Решение по вызову, который дошёл до ядра запросом разрешения. */
export function decide(call: ToolCall, f: PolicyFacts): Verdict {
  const paid = paidCommand(call);
  if (paid) return deny(paid);
  const c = plainPaths(call);
  const { name, input } = c;
  // Ход-отчёт: программа без своего слоя одобрения (Antigravity) присылает сюда каждый вызов — отказ, как в перехвате
  if (f.wrapUp) return deny(WRAP_DENY);
  // Браузер: вердикт тот же, что в перехвате. Сюда вызов приходит, когда перехват отправил его на карточку или режим
  // запуска спрашивает сам (у Джарвиса — на каждое действие): сайты открываются без карточки (решение владельца 12.12).
  // Карточка одна — отправка файла с диска: на Обычном и Авто, на Турбо без вопроса строкой в ленте (и у ведущего).
  // Секретный файл (.env, ключи, хранилище) — карточка на любом уровне.
  if (isBrowserTool(name)) {
    const v = f.browser(name, input);
    if (v.kind === "deny") return deny(v.message);
    if (v.kind === "free") return allow(input);
    const files = Array.isArray(input.filePaths) ? input.filePaths.filter((x): x is string => typeof x === "string") : [];
    if (!secretUpload(files, f.cwd) && tierOf(UPLOAD_RULE, levelOf(f)) === "allow") return allow(input, levelLine(levelOf(f), UPLOAD_RULE, `${shortTool(name)} ${files.join(", ")}`));
    return { do: "card", title: v.title, detail: v.detail, rule: UPLOAD_RULE };
  }
  // Лист опроса исполнителя ход не держит и ничего не делает, кроме листа в ленте: карточки на него нет ни в каком режиме.
  // Сообщение о проблеме среды — тоже: заметка ведущему и пункт «Жду», в проекте ничего не меняется
  // Будильник для себя — запись ядра и сообщение ядра этому же исполнителю: в проекте ничего не меняется
  // Показ файлов — карточка в ленте этого запуска
  if ((name === "mcp__owner__job" && f.kind === "worker" && f.ownerJob) || ownSheet(name, f) || ownProblem(name, f) || ownWake(name, f) || ownFiles(name, f)) return allow(input);
  if (name === "AskUserQuestion") return { do: "ask", questions: Array.isArray(input.questions) ? input.questions : [] };
  // Планировщик, которого Джарвис запустил сам (dispatch_worker, роль «план»): его план читает Джарвис, клик владельца
  // тут ничего не решает. План виден в ленте, а запуск остаётся в режиме plan — отказ на выход из него и есть граница:
  // правок этот исполнитель не начнёт. Запуск с карточки предложения и ручная сессия ждут клика: там после плана идут правки.
  if (name === "ExitPlanMode") return { do: "plan", plan: String(input.plan ?? ""), accepted: f.kind === "worker" && f.planAuto && f.mode === "plan" };
  const level = levelOf(f);
  const shown = () => (typeof input.command === "string" ? input.command : toolTarget(input) || shortTool(name));
  // Карточка по правилу или исход уровня допуска: «можно» строкой в ленте, отказ предохранителя со словами
  const byTier = (rule: string, cardV: Verdict): Verdict => {
    const out = tierOf(rule, level);
    if (out === "deny") return deny(fuseDeny(rule));
    if (out === "allow") return allow(input, levelLine(level, rule, shown()));
    return cardV;
  };
  const card = (rule: string = CARD_RULE.mode): Verdict => byTier(rule, { do: "card", title: permissionTitle(name, input), detail: permissionDetail(name, input), rule });
  const verdict = f.toolPolicy ? f.toolPolicy(name, input) : f.kind === "jarvis" ? jarvisPolicy(name, input) : null;
  if (verdict && "card" in verdict) {
    const v = verdict.card;
    // Полномочия ведущего (ключи, автономность, модель) — карточка на любом уровне (OWNER в TIERS); новый сайт выше Обычного
    // идёт без вопроса и в список сайтов не пишется
    return byTier(v.rule, { do: "card", title: v.title, detail: v.detail, rule: v.rule, ...(v.onAllow ? { onAllow: v.onAllow } : {}) });
  }
  if (verdict) return { do: "answer", result: verdict };
  // Джарвис: точечная правка файла вне agent/ — через карточку подтверждения с диффом прямо в чате. Код самого Jarvis
  // и настройки Claude Code — своими правилами: на Турбо они отказ, а не «можно»
  if (f.kind === "jarvis") return card(fileRule(name, input) ?? CARD_RULE.jarvisEdit);
  const lost = lostCall(name, input, f);
  if (lost) return deny(lost);
  // Предохранитель удаления — раньше правил и карточки (вызов программы без перехвата приходит сюда сразу): отказ со словами
  const fuse = deletionFuse(c);
  if (fuse && "deny" in fuse) return deny(fuse.deny);
  // Жёсткий список и правила ядра не одобряют ни белый список, ни режим: только клик владельца.
  // Причина стоит в заголовке карточки: владелец сразу видит, какое правило сработало.
  const why = ownerGateReason(name, input, deleteCtx(f));
  if (why) {
    const command = String(input.command ?? "");
    // ssh, который только читает сервер (sshReadOnly: белый список программ, буквальная удалённая команда), идёт без карточки
    // там же, где белый список локальных команд, — при включённом автоодобрении. Строка остаётся в журнале запуска.
    // Плану — карточка, как раньше: утренний обход сам запускает планировщиков, и читать сервер без владельца им незачем.
    const reads = why === SSH_RULE && name === "Bash" && f.role !== "plan" && f.mode !== "plan" && autoOn(f) ? sshReadOnly(command, f.cwd, "bash", deleteCtx(f)) : null;
    if (reads) return allow(input, { command, label: reads });
    const out = tierOf(why, level);
    if (out === "deny") return deny(fuseDeny(why));
    if (out === "allow") return allow(input, levelLine(level, why, command || shown()));
    // Категория рутины (CATEGORIES): только команда исполнителя с правками, где это правило единственное. Доверена
    // владельцем навсегда или разрешена до конца запуска — без карточки, строкой в журнале; иначе карточка с такой кнопкой.
    const cat = categoryOf(why);
    const routine = cat && f.kind === "worker" && f.role !== "plan" && f.mode !== "plan" && (name === "Bash" || name === "PowerShell") ? cat : null;
    // Прежнее доверие владельца «изменения на серверах» (NormalBase.servers) — только на Обычном: база Авто не касается
    if (routine === CATEGORIES.servers && level === "normal" && baseOf(f).servers) return allow(input, { command, label: `${TRUSTED_LABEL} · ${routine.what}` });
    if (routine && granted(f, { rule: routine.rule, tool: routine.tool })) return allow(input, { command, label: `${RUN_GRANT_LABEL} · ${routine.what}`, grant: routine.tool });
    // Разрешение владельца «до конца запуска» на деплой покрывает только команду деплоя целиком (runGrantTools) и только
    // свою программу. Команда идёт без карточки, но остаётся в журнале запуска с пометкой.
    const tools = grantTools(c, f);
    if (tools?.every((tool) => granted(f, { rule: DEPLOY_RULE, tool }))) return allow(input, { command, label: `${RUN_GRANT_LABEL} · ${DEPLOY_RULE}`, grant: tools.join(", ") });
    const hint = !tools && f.grants.length && why.includes(DEPLOY_RULE) ? "Разрешение на запуск эту команду не покрывает: в ней есть другое правило, путь вне проекта или часть, которую ядро не разобрало." : undefined;
    const offer = tools ? { grant: tools.map((tool) => ({ rule: DEPLOY_RULE, tool })) } : routine && f.runGrants ? { grant: [{ rule: routine.rule, tool: routine.tool }], grantWhat: routine.what } : {};
    return { do: "card", title: `${permissionTitle(name, input)} · ${why}`, detail: permissionDetail(name, input), rule: why, ...offer, ...(hint ? { hint } : {}) };
  }
  // Чтение и списки на claude.ai — без карточки в любом режиме; изменения уже ушли по правилу публикации выше
  if (cloudCall(name, input)?.change === false) return allow(input);
  // Программа без своего слоя одобрения: место её классификатора занимает ядро. Раньше файла плана: у её ролей без
  // правок запись не проходит нигде, в том числе в ~/.claude/plans (план у неё — итоговый текст хода).
  if (f.engine && !f.engine.classifier) {
    const own = soloVerdict(c, f, f.engine.guard);
    if (own) return own.do === "card" ? byTier(own.rule, own) : own;
  }
  // Файл плана в ~/.claude/plans пишет сам режим plan: это заметка вне проекта, а не правка кода.
  if (planFile(name, input)) return allow(input);
  // Список файлов папки данных Jarvis (Glob) — без карточки на любом уровне: имена, а не содержимое
  if (name === "Glob" && vaultFileTarget(input) && !vaultKeyTarget(name, input)) return allow(input);
  if (autoOn(f)) {
    const command = (name === "Bash" || name === "PowerShell") && typeof input.command === "string" ? input.command : null;
    // Безопасная команда (белый список в commands.ts, каждая часть составной) идёт без клика и пишется в журнал.
    const shell = name === "PowerShell" ? "powershell" : "bash";
    const v = command ? classifyCommand(command, f.cwd, shell) : null;
    if (command && v?.safe) return allow(input, { command, label: v.reason });
    // Файл скилла программа без инструмента чтения открывает командой: пути скиллов подходят только читающему поднабору
    const r = command && f.skills?.length ? classifyCommand(command, f.cwd, shell, { readOnly: true, reads: skillReads(f) }) : null;
    if (command && r?.safe) return allow(input, { command, label: r.reason });
    // Чтение в папке проекта, рабочих копиях того же репозитория и временной папке и запись во временную — без клика.
    // Правки в проекте решает режим запуска.
    if (freeRead(name, input, f)) return allow(input);
  }
  // Рабочая сессия: всё, что Claude Code не разрешил сам по настройкам и режиму, — на карточку. Инструмент MCP (письмо,
  // пост, сообщение от имени владельца) — своим правилом: на Авто он остаётся карточкой
  const rule = name.startsWith("mcp__") ? CARD_RULE.mcp : CARD_RULE.mode;
  // Уровни Авто и Турбо пропускают такой вызов, потому что его уже проверил режим auto. Проверка не сработала — решает
  // владелец на любом уровне: иначе непроверенное действие прошло бы само
  if (c.unchecked) return { do: "card", title: permissionTitle(name, input), detail: permissionDetail(name, input), rule, hint: UNCHECKED_HINT };
  return card(rule);
}

/** Подсказка карточки о вызове, который режим auto не смог проверить. */
export const UNCHECKED_HINT = "Проверка безопасности режима auto у Claude Code сейчас недоступна, поэтому решаешь ты. Разрешение — только на этот вызов.";

/** Строка журнала запуска о вызове, который ядро одобрило само на месте классификатора программы. */
export const SOLO_LABEL = "режим auto · решение ядра";
/** Служебные папки: правка в них — не обычная правка кода, а их файл — не обычная отправка (хуки git, настройки агентов, ключи). */
const SERVICE_DIRS = new Set([".git", ".claude", ".ssh", ...AGENTS_NAMES]);
const inServiceDir = (file: string) => file.split(/[\\/]/).some((seg) => SERVICE_DIRS.has(seg.toLowerCase()));

/** Упоминает ли вызов настройки программы: имя её папки в любом написании пути или сама папка настроек. */
function touchesGuard(c: ToolCall, cwd: string, guard: EngineGuard): boolean {
  // У файловых инструментов смотрим только куда они целят: содержимое правки не сканируется, как и у правил ядра, —
  // иначе карточкой легла бы любая правка файла, где эти имена просто упомянуты
  const texts = FILE_TOOLS.has(c.name) ? ["file_path", "notebook_path", "path", "pattern", "glob"].map((k) => c.input[k]).filter((v): v is string => typeof v === "string") : inputStrings(c.input);
  const words = guard.words.map((w) => w instanceof RegExp ? w : new RegExp(`${w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "i"));
  if (texts.some((t) => words.some((w) => w.test(t)))) return true;
  const dirs = guard.dirs.map((d) => path.resolve(d).replace(/\\/g, "/").toLowerCase());
  if (texts.some((t) => dirs.some((d) => t.replace(/\\+/g, "/").toLowerCase().includes(d)))) return true;
  const target = ["file_path", "notebook_path", "path"].map((k) => c.input[k]).find((v): v is string => typeof v === "string" && v !== "");
  return !!target && guard.dirs.some((d) => insideDir(path.resolve(cwd, target), d));
}

/** Отказ на чтение настроек программы-исполнителя: модель читает его в ответе инструмента и идёт дальше. */
export const GUARD_READ_DENY =
  "Ядро Jarvis: это папка настроек программы-исполнителя (хуки, MCP, учётка) — для задачи её читать не нужно, запрос отклонён без вопроса владельцу. Продолжай работу по файлам проекта; вывод своих шагов программа читает без ограничений.";

/**
 * Куда целит чтение, которое задело настройки программы: own — её рабочие файлы внутри папки настроек (guard.readable),
 * settings — остальная папка настроек движка (в том числе шаблоном поиска), project — только имя папки настроек
 * в пути проекта (.agents): это файлы проекта, судят общие правила чтения.
 */
function guardRead(c: ToolCall, cwd: string, guard: EngineGuard): "own" | "settings" | "project" {
  const raw = ["file_path", "notebook_path", "path"].map((k) => c.input[k]).find((v): v is string => typeof v === "string" && v !== "");
  const abs = path.resolve(cwd, raw ?? ".");
  const patterns = ["pattern", "glob"].map((k) => c.input[k]).filter((v): v is string => typeof v === "string");
  if (guard.dirs.some((d) => insideDir(abs, d))) {
    const own = guard.readable?.some((d) => insideDir(abs, d)) && !patterns.some((p) => /(^|[\\/])\.\.([\\/]|$)/.test(p) || path.isAbsolute(p));
    return own ? "own" : "settings";
  }
  const dirs = guard.dirs.map((d) => path.resolve(d).replace(/\\/g, "/").toLowerCase());
  return patterns.some((p) => dirs.some((d) => p.replace(/\\+/g, "/").toLowerCase().includes(d))) ? "settings" : "project";
}

/**
 * Чтение вне проекта, рабочих копий репозитория, временной папки и папки планов — категория рутины: карточка с кнопкой
 * «до конца запуска» у любого исполнителя, после клика такие чтения идут сами. Секреты по имени, хранилище и папка
 * Claude Code (транскрипты, настройки) этой кнопки не получают: null — карточка, как раньше.
 */
function readOutside(c: ToolCall, f: PolicyFacts): Verdict | null {
  const { name, input } = c;
  const raw = ["file_path", "notebook_path", "path"].map((k) => input[k]).find((v): v is string => typeof v === "string" && v !== "");
  const abs = path.resolve(f.cwd, raw ?? ".");
  if (f.kind !== "worker" || isSecretPath(abs) || vaultFileTarget(input) || secretSearch(name, input) || insideDir(abs, paths.claudeDir)) return null;
  const cat = CATEGORIES.readOutside;
  if (granted(f, { rule: cat.rule, tool: cat.tool })) return allow(input, { command: raw ?? abs, label: `${RUN_GRANT_LABEL} · ${cat.what}`, grant: cat.tool });
  return { do: "card", title: permissionTitle(name, input), detail: permissionDetail(name, input), rule: cat.rule, grant: [{ rule: cat.rule, tool: cat.tool }], grantWhat: cat.what };
}

/** Запись или правка, которую в проекте делают без клика: файл в папке проекта или временной, не секрет и не в служебной папке. */
function plainWrite(input: Record<string, unknown>, cwd: string): boolean {
  const target = typeof input.file_path === "string" ? input.file_path : "";
  if (!target) return false;
  const abs = path.resolve(cwd, target);
  if (!insideDir(abs, cwd) && !insideDir(abs, os.tmpdir())) return false;
  if (isSecretPath(abs) || vaultFileTarget(input)) return false;
  return !inServiceDir(path.relative(insideDir(abs, cwd) ? cwd : os.tmpdir(), abs));
}

/** Строка журнала запуска о читающей команде роли без правок. */
export const READ_ONLY_LABEL = "только чтение";
/** Начало отказа в роли без правок: модель программы читает его в ответе инструмента. */
export const READ_ONLY_DENY = "Роль только на чтение (разведка или план): ядро Jarvis пропускает чтение файлов в проекте и читающие команды — Get-ChildItem, Get-Content, Select-String, git status, git log, git diff, git show, без $, скобок и перенаправлений.";

/**
 * Роль без правок (разведка, план) у программы без своего слоя одобрения: «только чтение» держит ядро, а не обещание
 * программы. Держится на роли, а не на режиме: клик «разрешать правки до конца» переводит запуск из plan в acceptEdits.
 * Вердикт конечный — ниже по общему порядку сработали бы широкий белый список и запись во временную папку:
 * - чтение в проекте, временной папке и папке планов — без карточки; остальное чтение (вне проекта, секреты по имени) —
 *   null, то есть карточка, как у исполнителя с правками;
 * - команда из читающего поднабора белого списка (classifyCommand с readOnly) — сама при автоодобрении, без него —
 *   карточка; любая другая команда — отказ с причиной разбора;
 * - запись, правка, MCP, незнакомые инструменты и вызов, который движок не перевёл целиком, — отказ.
 * Жёсткий список, правила ядра и настройки программы стоят раньше и остаются карточкой; лист опроса ядра — тоже раньше.
 */
function readOnlyVerdict(c: ToolCall, f: PolicyFacts): Verdict | null {
  const { name, input } = c;
  if (READ_TOOLS.has(name)) return freeRead(name, input, f) ? allow(input) : readOutside(c, f);
  if ((name === "Bash" || name === "PowerShell") && typeof input.command === "string") {
    const v = name === "PowerShell" && typeof input.readCwd === "string"
      ? projectCommand(input.command, f.cwd, input.readCwd)
      : classifyCommand(input.command, f.cwd, name === "PowerShell" ? "powershell" : "bash", { readOnly: true, reads: skillReads(f) });
    if (!v.safe) return deny(`${READ_ONLY_DENY} Эта команда отклонена: ${v.reason}.`);
    return autoOn(f) ? allow(input, { command: input.command, label: `${READ_ONLY_LABEL} · ${v.reason}` }) : null;
  }
  return deny(`${READ_ONLY_DENY} Инструмент ${shortTool(name)} в этой роли закрыт.`);
}

/**
 * Вердикт на месте классификатора программы, которой он нужен, а его нет. Сюда вызов доходит после жёсткого списка
 * и правил ядра. null — решает общий порядок: белый список команд при автоодобрении, иначе карточка.
 * - настройки программы (её папка в проекте, папка настроек движка) — карточка в любом режиме и любой роли;
 * - роль без правок (разведка, план) — readOnlyVerdict;
 * - чтение в проекте и временной папке — без карточки при любом автоодобрении: у Claude Code так читает он сам;
 * - запись и правка в проекте — сами в режимах auto и acceptEdits, кроме секретов по имени и служебных папок;
 * - команда и инструмент MCP — сами только в режиме auto, со строкой в журнале запуска.
 */
function soloVerdict(c: ToolCall, f: PolicyFacts, guard: EngineGuard | undefined): Verdict | null {
  const { name, input } = c;
  // Служебные вызовы программы, которые её хук уже разрешил сам (список, состояние и снятие своей фоновой команды, шаги
  // плана): с 09.12 программа всё равно спрашивает о них ядро — 93 ложные карточки за неделю (разбор 12.12, а1).
  // send_input и create сюда не входят: ввод в идущую команду и новая задача — действие
  if (f.engine?.quiet?.(name, input)) return allow(input);
  if (guard && touchesGuard(c, f.cwd, guard)) {
    // Чтение в папке настроек движка: свои рабочие файлы программы (guard.readable — вывод её же шагов) — без карточки,
    // остальное — отказ со словами, без карточки: настройки для задачи читать незачем (журнал 24.11–08.12: 78 карточек,
    // все — чтение программой вывода своих шагов). Имя папки настроек в пути проекта (.agents) — дальше по общим
    // правилам чтения. Запись, правка и команды — карточка: так программа расширила бы себе полномочия.
    const read = READ_TOOLS.has(name) ? guardRead(c, f.cwd, guard) : null;
    if (read === "own") return allow(input);
    if (read === "settings") return deny(GUARD_READ_DENY);
    if (read !== "project") return { do: "card", title: `${permissionTitle(name, input)} · ${GUARD_RULE}`, detail: permissionDetail(name, input), rule: GUARD_RULE };
  }
  if (f.role === "inspect" || f.role === "plan") return readOnlyVerdict(c, f);
  if (READ_TOOLS.has(name)) return freeRead(name, input, f) ? allow(input) : readOutside(c, f);
  if ((name === "Write" || name === "Edit") && (f.mode === "auto" || f.mode === "acceptEdits") && plainWrite(input, f.cwd)) return allow(input);
  if (f.mode !== "auto") return null;
  if ((name === "Bash" || name === "PowerShell") && typeof input.command === "string") return allow(input, { command: input.command, label: SOLO_LABEL });
  if (name.startsWith("mcp__")) return allow(input, { command: `${shortTool(name)} ${JSON.stringify(input)}`, label: SOLO_LABEL });
  return null;
}

/** Короткая подпись инструмента для ленты и карточек. */
export function toolTarget(input: Record<string, unknown> | undefined): string {
  if (!input) return "";
  const s = (k: string) => (typeof input[k] === "string" ? (input[k] as string) : "");
  const f = s("file_path") || s("notebook_path") || s("path");
  if (f) return f.split(/[\\/]/).slice(-2).join("/");
  return (s("command") || s("pattern") || s("url") || s("query") || s("description") || s("prompt") || s("skill") || s("task") || s("question")).replace(/\s+/g, " ").slice(0, 160);
}

export function shortTool(name: string): string {
  return name.replace(/^mcp__(.+?)__/, "");
}

function permissionTitle(name: string, input: Record<string, unknown>): string {
  const n = shortTool(name);
  if (name === "Bash" || name === "PowerShell") return "Выполнить команду";
  if (name === "Write") return `Создать файл ${toolTarget(input)}`;
  if (name === "Edit" || name === "MultiEdit") return `Изменить ${toolTarget(input)}`;
  if (name === "WebFetch") return "Открыть страницу";
  if (name === "WebSearch") return "Поиск в интернете";
  if (name === "Agent" || name === "Task") return "Запустить субагента";
  if (name === "Workflow") return "Запустить Workflow: сценарий, где работают несколько агентов";
  const cloud = cloudCall(name, input);
  if (cloud) return cloud.title;
  return `Инструмент ${n}`;
}

function permissionDetail(name: string, input: Record<string, unknown>): string {
  if (typeof input.command === "string") return input.command.slice(0, 2000);
  if (name === "Edit" && typeof input.old_string === "string") return `${input.file_path}\n— ${String(input.old_string).slice(0, 400)}\n+ ${String(input.new_string ?? "").slice(0, 400)}`;
  if (name === "Write") return `${input.file_path}\n${String(input.content ?? "").slice(0, 600)}`;
  if (name === "Workflow" && typeof input.script === "string") return input.script.slice(0, 4000);
  // Вопрос ядру от самого движка (настройки программы в папке проекта): что это и содержимое, которое владелец должен увидеть
  if (typeof input.what === "string" && typeof input.content === "string") return `${input.what}\n\n${input.content.slice(0, 4000)}`;
  return JSON.stringify(input, null, 1).slice(0, 1500);
}

/**
 * Пути с секретами: имя из общего списка (core/secrets.ts — токен подписки, .env, ключи, учётные данные, хранилище и его
 * копии) и файл MCP Jarvis. Папка с таким именем (src/credentials) — не секрет. Для поиска запрещены и сами корни:
 * домашняя папка и всё выше неё, ~/.claude и ~/.jarvis — поиск по содержимому вывел бы и секретный файл внутри. Подпапки
 * ~/.jarvis (движки программ) под это не попадают.
 */
export function isSecretPath(p: string): boolean {
  const abs = path.resolve(p).toLowerCase();
  const home = paths.home.toLowerCase();
  const claude = paths.claudeDir.toLowerCase();
  if (secretName(path.basename(abs)) && !fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) return true;
  // MCP Jarvis: в env и заголовках серверов бывают ключи, как и в ~/.claude.json
  if (isJarvisMcp(abs)) return true;
  return insideDir(home, abs) || abs === claude || abs === path.dirname(JARVIS_MCP).toLowerCase();
}

/** Встроенные файловые инструменты: у них проверяется только путь, содержимое правки — нет. */
const FILE_TOOLS = new Set(["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Grep", "Glob"]);
const READ_TOOLS = new Set(["Read", "Glob", "Grep"]);
// Инструменты плана (TaskCreate и TaskUpdate — нынешний TodoWrite) ничего не выполняют: в них только текст пунктов
const TEXT_TOOLS = new Set(["ExitPlanMode", "AskUserQuestion", "TodoWrite", "TaskCreate", "TaskUpdate", "WebSearch"]);
export const PLANS_DIR = path.join(paths.claudeDir, "plans");

/** Запись файла плана: markdown в ~/.claude/plans. */
function planFile(tool: string, input: Record<string, unknown>): boolean {
  if (tool !== "Write" && tool !== "Edit" && tool !== "MultiEdit") return false;
  const file = typeof input.file_path === "string" ? input.file_path : "";
  return /\.md$/i.test(file) && insideDir(file, PLANS_DIR);
}

/**
 * Файловый вызов, который автоодобрение пропускает без клика: чтение и поиск в папке проекта, временной папке
 * и папке планов, запись во временную папку. Секреты и хранилище сюда не попадают. Правки в проекте — по режиму запуска.
 * near — рабочие копии того же репозитория (repoRoots в core/owned.ts): рецензент читает ветку в соседнем worktree,
 * это тот же проект. Спрашиваются только для чтения вне проекта.
 */
export function freeFileUse(tool: string, input: Record<string, unknown>, cwd: string, near?: () => readonly string[]): boolean {
  const target = ["file_path", "notebook_path", "path"].map((k) => input[k]).find((v): v is string => typeof v === "string" && v !== "");
  const abs = path.resolve(cwd, target ?? ".");
  if (isSecretPath(abs) || vaultFileTarget(input)) return false;
  const temp = insideDir(abs, os.tmpdir());
  if (READ_TOOLS.has(tool)) {
    if (secretSearch(tool, input)) return false;
    return temp || insideDir(abs, cwd) || insideDir(abs, PLANS_DIR) || !!near?.().some((r) => insideDir(abs, r));
  }
  return (tool === "Write" || tool === "Edit" || tool === "MultiEdit" || tool === "NotebookEdit") && temp && !!target;
}

/** Путь из команды можно прочитать как файл включённого скилла: команда читает содержимое, папка проверяется вся. */
const skillReads = (f: PolicyFacts) => (abs: string) => skillRead(abs, f.skills, isSecretPath, true);

/**
 * Чтение без карточки: файловый вызов по freeFileUse либо чтение внутри папки включённого скилла (skillRead в
 * core/skills.ts). Скилл владелец включил сам, и карточка на каждый его файл ничего бы не решала; запись туда, секреты по
 * имени, ссылки наружу и папки выключенных скиллов остаются карточкой.
 */
function freeRead(tool: string, input: Record<string, unknown>, f: PolicyFacts): boolean {
  if (freeFileUse(tool, input, f.cwd, () => repoRoots(f.cwd))) return true;
  const target = [input.file_path, input.path].find((v): v is string => typeof v === "string" && v !== "");
  if (!READ_TOOLS.has(tool) || !target) return false;
  // Шаблон с выходом наверх или полным путём искал бы уже не в папке скилла; у Grep pattern — текст, а не путь
  const globs = [input.glob, ...(tool === "Glob" ? [input.pattern] : [])].filter((v): v is string => typeof v === "string");
  if (secretSearch(tool, input) || globs.some((g) => /(^|[\\/{,])\.\.([\\/},]|$)/.test(g) || path.isAbsolute(g))) return false;
  return skillRead(path.resolve(f.cwd, target), f.skills, isSecretPath, tool === "Grep");
}

/**
 * Среди файлов отправки на сайт есть секрет: секретный путь, файл хранилища или служебная папка (в настройках бывают ключи). Путь — настоящий, без ссылок; относительный считается от папки запуска. Такая
 * отправка — карточка и на Турбо.
 */
export function secretUpload(paths: readonly string[], cwd: string): boolean {
  return paths.some((p) => {
    let real = path.resolve(cwd, p);
    try {
      real = fs.realpathSync(real);
    } catch {
      // файла нет: судим по названному пути
    }
    return inServiceDir(real) || isSecretPath(real) || isVaultPath(real);
  });
}

/** Все строки входа инструмента, на любой глубине. */
function inputStrings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v);
  else if (Array.isArray(v)) for (const x of v) inputStrings(x, out);
  else if (v && typeof v === "object") for (const x of Object.values(v)) inputStrings(x, out);
  return out;
}

/**
 * Почему вызов исполнителя ждёт клика владельца, или null. Команды — по всему жёсткому списку. Файловые
 * инструменты — только по пути к хранилищу: содержимое Write/Edit не сканируется, в коде самого Jarvis
 * эти строки есть в каждом файле. Всё остальное (WebFetch, MCP владельца — браузер, HTTP-клиенты) — по правилам
 * ядра Jarvis во всех строках входа: так MCP не откроет панель и не нажмёт карточку. del — удаление своих путей
 * (временная папка, рабочие копии репозитория запуска, без ссылок наружу) правилом не считается.
 */
export function ownerGateReason(tool: string, input: Record<string, unknown>, del?: DeleteCtx): string | null {
  // В составной команде правил может сработать несколько: в заголовке карточки стоят все, а не первое.
  if (tool === "Bash" || tool === "PowerShell") {
    if (typeof input.command !== "string") return null;
    const shell: Shell = tool === "PowerShell" ? "powershell" : "bash";
    const reasons = ownerReasons(input.command, shell, del);
    // Папка данных Jarvis: список файлов — без правила, чтение содержимого — своё правило (на Авто и Турбо без вопроса),
    // остальное (запись, скрипт) — правило папки данных
    const i = reasons.indexOf(DATA_RULE);
    if (i !== -1) {
      const use = dataUse(input.command, shell);
      if (use === "list") reasons.splice(i, 1);
      else if (use === "read" && !readsWhole(input.command)) reasons[i] = CARD_RULE.dataRead;
    }
    return reasons.join(", ") || null;
  }
  if (FILE_TOOLS.has(tool)) {
    const target = ["file_path", "notebook_path", "path"].map((k) => input[k]).find((v): v is string => typeof v === "string" && v !== "");
    if (vaultKeyTarget(tool, input)) return VAULT_RULE;
    if (target && isTokenPath(target)) return TOKEN_RULE;
    if (target && isJarvisMcp(target)) return MCP_KEYS_RULE;
    if (vaultFileTarget(input)) return tool === "Glob" ? null : READ_TOOLS.has(tool) ? CARD_RULE.dataRead : DATA_RULE;
    // Запись в настройки Claude Code (хуки, разрешения) мимо классификатора: файлы плана — заметки, их пишет режим plan
    if (target && !READ_TOOLS.has(tool) && insideDir(path.resolve(target), paths.claudeDir) && !planFile(tool, input)) return CARD_RULE.claudeSettings;
    return null;
  }
  // Вход этих инструментов — текст для человека или поисковика, им ничего не открыть.
  if (TEXT_TOOLS.has(tool)) return null;
  // У страницы действует адрес: prompt — вопрос к её тексту, а имя функции DPAPI в адресе — документация.
  if (tool === "WebFetch") return typeof input.url === "string" ? coreOnly(input.url, { dpapi: false }) : null;
  for (const s of inputStrings(input)) {
    const why = coreOnly(s);
    if (why) return why;
  }
  // Публикация страницы, облачный агент, отправка в проект claude.ai — то же правило, что у деплоя командой
  return cloudCall(tool, input)?.change ? DEPLOY_RULE : null;
}

/** Список программ, которые только перечисляют файлы, а не читают их содержимое. */
const LIST_LABELS = new Set(["ls", "dir", "get-childitem", "gci", "test-path", "stat", "du", "tree", "find", "get-item", "pwd", "cd", "measure-object", "measure", "select-object", "select", "sort-object", "sort", "format-table", "format-list", "out-string", "wc", "realpath", "basename", "dirname", "file", "echo", "write-output"]);

/**
 * Что команда делает с папкой данных Jarvis: list — только перечисляет файлы, read — читает содержимое (журналы запусков,
 * настройки), other — пишет или запускает. Судит тот же белый список «только чтение», что у разведки, с папкой данных
 * в роли проекта; %LOCALAPPDATA% и $env:LOCALAPPDATA раскрываются в путь.
 */
export function dataUse(command: string, shell: Shell): "list" | "read" | "other" {
  const v = classifyCommand(expandEnvDirs(command), paths.data, shell, { readOnly: true });
  if (!v.safe) return "other";
  return v.reason.split(", ").every((l) => LIST_LABELS.has(l.split(" ")[0]!.toLowerCase())) ? "list" : "read";
}

/** Чтение всей папки данных разом (`grep -r … Jarvis`, `cat Jarvis/*`) захватило бы хранилище и вход издалека. */
function readsWhole(command: string): boolean {
  // «"$LOCALAPPDATA"/Jarvis/r*» и «"$LOCALAPPDATA/Jarvis/r*"» для оболочки — один путь
  const text = expandEnvDirs(command.replace(/["']/g, ""));
  const after = [...text.matchAll(new RegExp(DATA_PATH, "gi"))].map((m) => /^[\\/]*([^\\/\s"'`;|&)]*)/.exec(text.slice(m.index + m[0].length))![1]!);
  return after.some((s) => /[*?[{$]/.test(s) || (!s && /\s-(?:\w*[rR]\w*|-recursive)(?![\w-])|(?:^|[\s;&|(])rg(?:\.exe)?\s|[*?]/.test(text)));
}

const isJarvisMcp = (p: string) => normPath(path.resolve(p)) === normPath(JARVIS_MCP);

/** Токен подписки и учётка Claude Code: ~/.claude/.credentials.json, ~/.claude.json. */
export function isTokenPath(p: string): boolean {
  const base = path.basename(p).toLowerCase();
  return base === ".credentials.json" || base === ".claude.json";
}

/** Папка входа издалека: ключи связи и сертификата, секрет кодов, журнал входов. */
const REMOTE_DIR = path.join(paths.data, "remote");

/** Файловый вызов целит в само хранилище ключей, его копии или папку входа издалека (не во всю папку данных). */
function vaultKeyTarget(tool: string, input: Record<string, unknown>): boolean {
  for (const k of ["file_path", "notebook_path", "path"]) {
    const v = input[k];
    if (typeof v !== "string" || !v) continue;
    if (isVaultName(v)) return true;
    // Поиск по содержимому от папки данных или выше неё прочёл бы и то и другое; назван один файл — не прочтёт
    const whole = tool === "Grep" && !/^[\w.-]+$/.test(String(input.glob ?? ""));
    // Сетевой путь судится по тексту: placeKey пошёл бы за ним в сеть и держал бы ядро, пока узел не ответит
    if (netData(v)) {
      if (whole || REMOTE_NAME.test(v)) return true;
      continue;
    }
    const key = placeKey(v);
    if (isVaultName(key) || insideDir(path.resolve(v), REMOTE_DIR) || insideDir(key, placeKey(REMOTE_DIR)) || (whole && insideDir(placeKey(REMOTE_DIR), key))) return true;
  }
  return ["pattern", "glob"].some((k) => {
    const v = input[k];
    return typeof v === "string" && (/vault[^/\\]*\.json|jarvis-keys-/i.test(v) || (DATA_PATH.test(v) && REMOTE_NAME.test(v)));
  });
}
const REMOTE_NAME = /[\\/]remote(?![\w-])/i;
/** Папка данных сетевым путём, который к букве диска не привести (общая папка Users, том по номеру): узнаётся по тексту. */
const netData = (p: string) => /^[\\/]{2}/.test(ownDisk(p)) && DATA_PATH.test(p);

/**
 * Своё правило у правки файла, которое строже обычной правки: код Jarvis (у ведущего), настройки Claude Code, папка
 * данных. null — обычная правка.
 */
function fileRule(name: string, input: Record<string, unknown>): string | null {
  if (name !== "Write" && name !== "Edit" && name !== "MultiEdit" && name !== "NotebookEdit") return null;
  const raw = String(input.file_path ?? input.notebook_path ?? "");
  if (!raw) return null;
  const abs = path.resolve(raw);
  if (insideDir(abs, paths.claudeDir) && !planFile(name, input)) return CARD_RULE.claudeSettings;
  // Код Jarvis ведущий правит только карточкой, на Турбо — никак
  if (isJarvisCode(abs)) return CARD_RULE.jarvisCode;
  return null;
}

/** Имя файла хранилища ключей, где бы он ни лежал. */
export const isVaultName = (p: string): boolean => /^(?:vault[\w.-]*\.json(?:\.tmp)?|jarvis-keys-.*\.json)$/i.test(path.basename(p));
/** Хранилище ключей, его резервные копии и вся папка данных Jarvis (журналы запусков, настройки). */
export function isVaultPath(p: string): boolean {
  if (!p) return false;
  if (isVaultName(p) || netData(p)) return true;
  return insideDir(path.resolve(p), paths.data) || insideDir(placeKey(p), placeKey(paths.data));
}

/** Файловый вызов исполнителя целит в хранилище: путь файла, папка поиска или шаблон Glob/Grep. */
export function vaultFileTarget(input: Record<string, unknown>): boolean {
  for (const k of ["file_path", "notebook_path", "path"]) if (typeof input[k] === "string" && isVaultPath(input[k] as string)) return true;
  return ["pattern", "glob"].some((k) => typeof input[k] === "string" && (/vault[^/\\]*\.json|jarvis-keys-/i.test(input[k] as string) || DATA_PATH.test(input[k] as string)));
}

/** Поиск целит в файлы секретов: шаблон имён у Glob и glob у Grep. Что Grep ищет внутри файлов (pattern) — не имена. */
function secretSearch(tool: string, input: Record<string, unknown>): boolean {
  return (tool === "Glob" ? [input.pattern] : tool === "Grep" ? [input.glob] : []).some((g) => typeof g === "string" && secretGlob(g));
}

function safeReadPolicy(name: string, input: Record<string, unknown>): PermissionResult | null {
  if (name !== "Read" && name !== "Glob" && name !== "Grep") return null;
  const target = String(input.file_path ?? input.path ?? "");
  if (target && isSecretPath(target)) return { behavior: "deny", message: "Этот файл содержит ключи или токен подписки — читать его нельзя." };
  // Разведка и Джарвис не читают хранилище, копии и папку данных Jarvis (журналы запусков, настройки)
  if (vaultFileTarget(input)) return { behavior: "deny", message: "Это файлы хранилища ключей или данных Jarvis — читать их нельзя." };
  if (secretSearch(name, input)) return { behavior: "deny", message: "Поиск по файлам секретов (.env, ключи, учётные данные) запрещён." };
  // Исключения дописываются и к широкому glob: он отменяет .gitignore, и `**/*` выдал бы содержимое .env
  if (name === "Grep") return { behavior: "allow", updatedInput: { ...input, glob: [input.glob, SECRET_EXCLUDE].filter(Boolean).join(" ") } };
  return { behavior: "allow", updatedInput: input };
}

/** Отказ ведущему не на Claude на прямую запись в память: куда идти вместо неё. */
export const MEMORY_DIRECT =
  "Память Jarvis (agent/) у ведущего на этой программе меняется только инструментом memory ядра: read — страница и её отпечаток, append — дописать в конец, replace — заменить фрагмент, указав отпечаток из read. Прямая запись в agent/ закрыта: программа пишет файл без сверки свежести и затёрла бы правки другого ведущего.";

/**
 * Запись в agent/ ведущего, чья программа правит файлы без сверки свежести (traits.projectRules: false): отказ с
 * указанием на инструмент memory. null — запись идёт обычным порядком (Claude Code: Read перед Edit).
 */
export function memoryWrite(memoryTool: boolean): PermissionResult | null {
  return memoryTool ? { behavior: "deny", message: MEMORY_DIRECT } : null;
}

/**
 * Политика Джарвиса в панели. Bash запрещён (он читает чужие транскрипты). Чтение и веб-поиск —
 * без спроса (кроме секретов). Запись в память (paths.memory) — без спроса; точечная правка обычных файлов вне
 * неё возвращает null → уходит на карточку подтверждения с диффом прямо в чате.
 */
export function jarvisPolicy(name: string, input: Record<string, unknown>, o: { memoryTool?: boolean } = {}): PermissionResult | null {
  const readRes = safeReadPolicy(name, input);
  if (readRes) return readRes;
  if (name === "WebSearch" || name === "WebFetch") return { behavior: "allow", updatedInput: input };
  if (name === "Write" || name === "Edit" || name === "MultiEdit" || name === "NotebookEdit") {
    const file = String(input.file_path ?? input.notebook_path ?? "");
    if (!file) return { behavior: "deny", message: "Не указан путь к файлу." };
    if (isSecretPath(file)) return { behavior: "deny", message: "Этот файл содержит ключи или секреты — изменять его нельзя." };
    // Папка данных Jarvis (настройки, уровни допуска, профили помощников, журналы): ведущий её не пишет ни на каком уровне
    if (isVaultPath(file)) return { behavior: "deny", message: "Это папка данных Jarvis (настройки, уровни допуска, журналы) — ведущий её не меняет. Что нужно поменять, скажи владельцу." };
    // По настоящему пути: ссылка из памяти наружу не делает чужой файл памятью
    if (insideDir(placeKey(file), placeKey(paths.memory))) return memoryWrite(o.memoryTool === true) ?? { behavior: "allow", updatedInput: input };
    return null;
  }
  if (name.startsWith("mcp__jarvis__")) return { behavior: "allow", updatedInput: input };
  return { behavior: "deny", message: `Инструмент ${name} Джарвису в панели недоступен.` };
}

/** Политика агента-разведчика (role: inspect): только чтение кода и поиск без секретов, никаких правок и команд. */
export function inspectPolicy(name: string, input: Record<string, unknown>): PermissionResult {
  const readRes = safeReadPolicy(name, input);
  if (readRes) return readRes;
  return { behavior: "deny", message: `Режим разведки: доступен только просмотр файлов (Read, Glob, Grep); инструмент ${name} отключён.` };
}

/**
 * Разведка с MCP-серверами, которые ведущий запросил явно (параметр mcp у dispatch_worker, core/mcp.ts): инструменты этих
 * серверов идут без карточки — ради них разведку и запускали (ресерч через gemini-notebook-mcp), остальное — inspectPolicy.
 * Браузерный сервер разведке не запрашивается: его отказ ядро даёт раньше, при запуске.
 */
export function inspectPolicyWith(servers: readonly string[]): (name: string, input: Record<string, unknown>) => PermissionResult {
  if (!servers.length) return inspectPolicy;
  return (name, input) => (servers.some((s) => name.startsWith(`mcp__${s}__`)) ? { behavior: "allow", updatedInput: input } : inspectPolicy(name, input));
}
