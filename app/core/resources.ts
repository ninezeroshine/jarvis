// Ресурсы запусков: дерево процессов каждого запуска, бронь памяти под старт, тормоз и снятие дерева. Авария 11.12:
// ворота смотрели только на свободную память в момент старта, тревога называла PID, а не запуск, исполнитель плодил
// whisper и после тревоги, а остановка оставляла vite и Chromium сиротами. Здесь — вся политика ресурса; планировщик
// запусков (core/control.ts) только спрашивает модуль: можно ли стартовать, чьё это, тормозить ли, а Run сообщает,
// когда поднял и потерял свой процесс. Замер — core/machine.ts; потолка числа запусков здесь нет (решение владельца 11.12).
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { writeAtomic } from "./files.ts";
import { ALARM_GB, ALARM_STREAK, GB, copyGroups, gb, type Machine, type Mem, type RawProc } from "./machine.ts";

/** Ожидаемая память запуска без истории: тяжёлый (сборка, dev-сервер, браузер, CAD) и лёгкий (разведка, план). */
export const HEAVY_BYTES = 3 * GB;
export const LIGHT_BYTES = 0.5 * GB;
/** Потолок ожидания по истории: один выброс не должен держать машину. */
export const EXPECT_MAX = 8 * GB;
/** Кругов «снимок — снятие» у команды проекта; последний только проверяет. */
const CUT_ROUNDS = 4;
/** Бронь живёт, пока запуск молод: дальше его память видна сама — в свободной памяти машины. */
export const RESERVE_MS = 10 * 60_000;
/**
 * Тормоз держит команду не дольше этого: потом отказ со словами, работа сохраняется отчётом. Пять минут, а не дольше:
 * простой длиннее жизни кэша промпта стоит повторного чтения всего контекста (совет консультанта 12.12).
 */
export const BRAKE_MAX_MS = 5 * 60_000;
export const BRAKE_POLL_MS = 5_000;
/** Сколько ждать после выхода корня, прежде чем снимать дерево: SDK закрывает процесс штатно за ~2 с. */
export const SWEEP_GRACE_MS = 4_000;
/**
 * Долгая загрузка процессора: выше CPU_BUSY_PCT дольше CPU_BUSY_MS — тяжёлые исполнители не стартуют (факт 12.12: 51 python
 * CAD-расчётов мастерской держали процессор на 87–99 %, тест со временем у UI Library падал, ffmpeg шёл в 20 раз медленнее).
 */
export const CPU_BUSY_PCT = 85;
export const CPU_BUSY_MS = 5 * 60_000;
/** Тормоз не держит запуск легче этого: тормозят тяжёлых. */
export const BRAKE_MIN_BYTES = 0.3 * GB;
/** Пик в историю проекта — только у запуска, который прожил столько и был замерен. */
const PEAK_MIN_MS = 60_000;
/** Живы только ведущие, исполнителей нет: снимок процессов не чаще этого. */
export const IDLE_SNAPSHOT_MS = 5 * 60_000;
const HISTORY_N = 5;
const MEMBERS_MAX = 400;
/** Допуск по времени рождения: CIM даёт его с точностью до микросекунд, ps — до секунды (etimes). */
const BORN_TOLERANCE_MS = 2000;
/** Корень, которого ещё не видели в снимке, рождён в этом окне вокруг сообщения Run о нём (spawn → spawned синхронно). */
const ROOT_WINDOW_MS = 5000;

export type ResClass = "work" | "read" | "command";
/** Что ядро знает о запуске до старта: по этому — ожидаемая память. */
export interface StartInfo {
  /** Папка проекта: ключ истории. */
  cwd: string;
  role: "inspect" | "plan" | "work" | null;
  browser: boolean;
  /** Команда проекта, которую запустил владелец (core/actions/): своя история пиков, тормоз её не касается. */
  command?: true;
}
/** Память дерева запуска по последнему снимку. */
export interface RunUsage {
  bytes: number;
  procs: number;
  /** Самая тяжёлая программа дерева: «whisper.exe ×15» или «node.exe». */
  top: string;
  /** Отдельно запущенные процессы (родитель ушёл, пока запуск работал): при обычном конце ядро их не снимает. */
  detached: number;
  /** Загрузка процессора деревом между двумя последними снимками, % всей машины; null — снимок пока один. */
  cpu: number | null;
}

interface Member {
  pid: number;
  born: number;
  /** Имя программы; у дерева прошлой жизни ядра его нет. */
  name?: string;
  /** Отпущен самим исполнителем: родитель ушёл, пока корень был жив (start, Start-Process, служба владельца). */
  detached?: true;
}
/** Кто запустил процесс: команда агента Workflow, команда исполнителя, сама программа (сервер MCP) или неизвестно. */
type Origin = "flow" | "main" | "own" | "unknown";
interface Tree {
  root: { pid: number; born: number | null; at: number };
  live: boolean;
  cls: ResClass;
  key: string;
  members: Map<number, Member>;
  /** Умершие члены: по ним находятся сироты, рождённые до их смерти. */
  gone: Map<number, Gone>;
  /** Дерево прошлой жизни ядра: снимаются только точные pid и рождение, без поиска сирот. */
  exact?: true;
  /** Запуск команды проекта, чьё это дерево: в следующей жизни ядра по нему отвечают, снята ли команда. */
  command?: string;
  /** Корень такого дерева виден живым: с этого снимка его сироты доказаны, как у своего. */
  seen?: true;
  usage: RunUsage | null;
  peak: number;
  sampled: boolean;
  /** Не worker: тормоз и бронь его не касаются, учёт и снятие дерева — касаются. */
  worker: boolean;
  /** Остановлен владельцем или ведущим: снимается всё дерево, вместе с отпущенным. */
  stopped?: true;
  /** Процесс снят ради Workflow: уходит запущенное его агентами, остальное остаётся и называется. */
  cut?: (main: string[], unknown: string[]) => void;
  /** Команды оболочки, известные до запуска: по ним узнаётся, чья оболочка. */
  cmds: { key: string; by: "flow" | "main" | "unknown" }[];
  /** Происхождение виденных процессов; умершие нужны их сиротам. */
  by: Map<number, { born: number; by: Origin }>;
  /** Процессорное время процессов дерева в прошлом снимке: по разнице — загрузка. */
  cpuPrev?: { at: number; by: Map<number, number> };
}

export interface ResourcesDeps {
  machine: Machine;
  /** Файл учёта: деревья (их добивают после перезапуска ядра) и история пиков по проектам. Нет — в памяти. */
  file?: string;
  now?: () => number;
  /** Снять процессы. Подмена в проверках: настоящие процессы не трогаются. */
  kill?: (pids: number[]) => Promise<void>;
  /** PID ядра и его предков: их не трогает никто. */
  self?: number[];
}

/** Ключ папки: прямые косые, без регистра на Windows. */
export function placeOf(p: string): string {
  const k = path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "");
  return process.platform === "win32" ? k.toLowerCase() : k;
}

export const clsOf = (role: StartInfo["role"], command = false): ResClass => (command ? "command" : role === "inspect" || role === "plan" ? "read" : "work");

/**
 * Ожидаемая память запуска: разведка и план — лёгкие; работа — по факту, наибольший пик последних запусков этого
 * проекта (от лёгкого до EXPECT_MAX), без истории — тяжёлый; браузер — не меньше тяжёлого (Chromium сам по себе гигабайты).
 */
export function expectBytes(info: StartInfo, history: Record<string, number[]>): { bytes: number; from: "history" | "class" } {
  const cls = clsOf(info.role, info.command);
  if (cls === "read" && !info.browser) return { bytes: LIGHT_BYTES, from: "class" };
  const peaks = history[`${placeOf(info.cwd)}|${cls}`] ?? [];
  const base = peaks.length ? Math.min(EXPECT_MAX, Math.max(LIGHT_BYTES, ...peaks)) : HEAVY_BYTES;
  return { bytes: info.browser ? Math.max(base, HEAVY_BYTES) : base, from: peaks.length ? "history" : "class" };
}

/** Умерший член дерева: когда родился и в каком снимке его впервые не стало. Его сирота родилась между этими временами. */
export interface Gone {
  born: number;
  goneAt: number;
}

/**
 * Главный процесс браузера владельца: Chrome или Edge без своей папки профиля и не дочерний (--type=). Исполнитель мог
 * поднять его открытием страницы при закрытом браузере — тогда он оказался бы в дереве запуска; его и всё под ним ядро
 * не считает и не снимает.
 */
export const ownerBrowser = (p: RawProc) => /^(chrome|msedge)(\.exe)?$/i.test(p.name) && !/--user-data-dir/i.test(p.cmd) && !/--type=/i.test(p.cmd);

/**
 * Дерево запуска по снимку, сделанному в момент at. Корень и запомненные члены, живые с тем же рождением; от них —
 * потомки (родитель в дереве, ребёнок не старше родителя: PID на Windows выдаются заново). Сироты (orphans) — процессы,
 * чей родитель — умерший член дерева или корень, рождённые после него и не позже снимка, где его не стало: позже этот PID
 * мог занять чужой процесс. Главный браузер владельца и всё под ним, ядро и его предки (self) в дерево не входят.
 * gone — умершие члены вместе с прежними; rootAlive — корень жив в этом снимке.
 */
export function treeOf(
  procs: readonly RawProc[],
  root: { pid: number; born: number | null; at: number },
  members: ReadonlyMap<number, Member>,
  self: readonly number[],
  o: { at: number; gone?: ReadonlyMap<number, Gone>; orphans?: boolean },
): { list: RawProc[]; rootAlive: boolean; gone: Map<number, Gone> } {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  // Тот же процесс — только доказанно: PID и время рождения в допуске. Рождение неизвестно (нет CreationDate) — чужой
  const same = (p: RawProc | undefined, born: number) => !!p && p.born !== undefined && Math.abs(p.born - born) < BORN_TOLERANCE_MS;
  const r = byPid.get(root.pid);
  // Корень, которого ещё не видели: рождён в окне вокруг момента, когда Run сообщил о нём, — не раньше и не позже
  const rootAlive = root.born !== null ? same(r, root.born) : !!r && r.born !== undefined && Math.abs(r.born - root.at) <= ROOT_WINDOW_MS;
  const inTree = new Map<number, RawProc>();
  const gone = new Map(o.gone ?? []);
  const lost = (pid: number, born: number) => void (gone.has(pid) || gone.set(pid, { born, goneAt: o.at }));
  if (rootAlive) inTree.set(r!.pid, r!);
  else lost(root.pid, root.born ?? root.at - ROOT_WINDOW_MS);
  for (const m of members.values()) {
    if (m.pid === root.pid) continue;
    const p = byPid.get(m.pid);
    if (same(p, m.born)) inTree.set(p!.pid, p!);
    else lost(m.pid, m.born);
  }
  // Мёртвый PID, который снова занят чужим, умер не позже рождения этого чужого: сироты — только до этого момента.
  // Рождение чужого неизвестно — границы нет, сирот по этому PID не ищем
  for (const [pid, g] of gone) {
    const p = byPid.get(pid);
    if (!p || inTree.has(pid)) continue;
    if (p.born === undefined) gone.delete(pid);
    else if (p.born < g.goneAt) gone.set(pid, { born: g.born, goneAt: p.born });
  }
  const banned = new Set<number>(self);
  for (const p of procs) if (ownerBrowser(p)) banned.add(p.pid);
  // Потомки и сироты — до неподвижной точки: снимок плоский, порядок родителей и детей в нём любой
  for (let grew = true; grew; ) {
    grew = false;
    for (const p of procs) {
      if (inTree.has(p.pid) || p.ppid === undefined) continue;
      if (banned.has(p.pid) || banned.has(p.ppid)) {
        if (!banned.has(p.pid)) (banned.add(p.pid), (grew = true));
        continue;
      }
      // Рождение неизвестно — не доказать, что это потомок, а не чужой процесс со старым номером родителя
      if (p.born === undefined) continue;
      const parent = inTree.get(p.ppid);
      const g = o.orphans === false ? undefined : gone.get(p.ppid);
      const born = p.born;
      if ((parent && parent.born !== undefined && born >= parent.born - 1000) || (g && born >= g.born - 1000 && born <= g.goneAt)) {
        inTree.set(p.pid, p);
        grew = true;
      }
    }
  }
  for (const id of banned) inTree.delete(id);
  return { list: [...inTree.values()], rootAlive, gone };
}

/**
 * Кого тормозить при тревоге: самых тяжёлых, пока их сумма не покроет нехватку (deficit), но хотя бы одного; легче
 * BRAKE_MIN_BYTES не тормозим. Замера ещё нет ни у кого — тормозим всех: тяжёлых не отличить.
 */
export function brakeSet(usage: readonly { runId: string; bytes: number }[], deficit: number): string[] {
  if (!usage.length) return [];
  if (usage.every((u) => u.bytes === 0)) return usage.map((u) => u.runId);
  const out: string[] = [];
  let sum = 0;
  for (const u of [...usage].sort((a, b) => b.bytes - a.bytes)) {
    if (u.bytes < BRAKE_MIN_BYTES || (out.length && sum >= deficit)) break;
    out.push(u.runId);
    sum += u.bytes;
  }
  return out;
}

/** Программы дерева именами, без повторов; окно консоли (conhost) — не программа. */
const namesOf = (list: readonly RawProc[]) => [...new Set(list.map((p) => p.name).filter((n) => !/^conhost/i.test(n)))];

/** Самая тяжёлая программа дерева словами: «whisper.exe ×15» — копии суммой, одна — просто имя. */
function topWord(list: readonly RawProc[]): string {
  const g = copyGroups(list, 1, 0)[0];
  return g ? (g.n > 1 ? `${g.name} ×${g.n}` : g.name) : "";
}

/**
 * Команда, которую тормоз пропускает: остановка процессов, git (сохранить работу) и чтение. Каждое звено цепочки (&&,
 * ||, ;, перевод строки) и конвейера (|) — такая программа: «Get-Process … | Where-Object … | Stop-Process»,
 * «ps … | grep vite | awk … | xargs kill». Разделители внутри кавычек и скобок — не разделители: git commit -m "a; b"
 * — одна команда. Это не разбор shell: ошибка в сторону «держать» стоит минуты ожидания, а не памяти машины.
 */
const KILL = /^(kill|pkill|killall|taskkill(\.exe)?|stop-process|spps|tskill|kill-port|fkill|stop-job)$/i;
const LIGHT_PROGS =
  /^(git|ls|dir|cat|type|head|tail|grep|rg|find|wc|pwd|echo|which|where|stat|du|df|free|ps|tasklist(\.exe)?|netstat|get-childitem|gci|get-content|gc|get-process|gps|get-item|get-nettcpconnection|get-ciminstance|select-string|sls|test-path|cd|set-location|sleep|start-sleep|true|false|printf|sort|uniq|cut|tr|sed|awk|jq|date|whoami|hostname|ss|lsof|where-object|\?|select-object|select|sort-object|format-table|ft|format-list|fl|out-string|measure-object|write-output|write-host)$/i;
/** Обёртки, после которых программа — следующее слово: sudo, npx, xargs (с флагами). */
const PASS_THROUGH = /^(sudo|npx|xargs|nohup|time|exec)$/i;

/** Части команды по разделителям вне кавычек и скобок: [[звенья конвейера], …] для каждой части цепочки. */
export function shellParts(command: string): string[][] {
  const chain: string[][] = [];
  let pipe: string[] = [];
  let cur = "";
  let quote: string | null = null;
  let depth = 0;
  const cut = (endsChain: boolean) => {
    if (cur.trim()) pipe.push(cur.trim());
    cur = "";
    if (endsChain) {
      if (pipe.length) chain.push(pipe);
      pipe = [];
    }
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const two = command.slice(i, i + 2);
    if (quote) {
      // \ в двойных кавычках bash и ` в PowerShell экранируют следующий знак
      if ((c === "\\" || c === "`") && quote === '"') (cur += c + (command[i + 1] ?? "")), i++;
      else {
        if (c === quote) quote = null;
        cur += c;
      }
      continue;
    }
    if (c === '"' || c === "'") (quote = c), (cur += c);
    else if (c === "(" || c === "{" || c === "[") (depth++, (cur += c));
    else if ((c === ")" || c === "}" || c === "]") && depth > 0) (depth--, (cur += c));
    else if (depth > 0) cur += c;
    else if (two === "&&" || two === "||") (cut(true), i++);
    else if (c === ";" || c === "\n" || c === "\r") cut(true);
    else if (c === "|") cut(false);
    else cur += c;
  }
  cut(true);
  return chain;
}

/** Программа звена: первое слово без обёрток (cmd /c, powershell -Command, sudo, npx, xargs -r, «&», FOO=bar), без пути и кавычек. */
function progOf(seg: string): { prog: string; rest: string } {
  let s = seg.trim().replace(/^[({]\s*/, "").replace(/^&\s+/, "");
  while (/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/.test(s)) s = s.replace(/^[A-Za-z_][A-Za-z0-9_]*=\S*\s+/, "");
  const words = s.split(/\s+/);
  let i = 0;
  const bare = (w: string | undefined) => (w ?? "").replace(/^["']|["']$/g, "").split(/[\\/]/).pop() ?? "";
  while (i < words.length - 1 && PASS_THROUGH.test(bare(words[i]))) {
    i++;
    while (i < words.length - 1 && /^-/.test(words[i]!)) i++;
  }
  return { prog: bare(words[i]), rest: words.slice(i + 1).join(" ") };
}

/** Обёртка оболочки с командой в кавычках: «powershell -Command "…"», «cmd /c "…"», «bash -c '…'» — её текст. */
function wrapped(seg: string): string | null {
  const m = seg.trim().match(/^(?:cmd(?:\.exe)?\s+\/[a-z](?:\s+\/[a-z])*|(?:powershell|pwsh)(?:\.exe)?(?:\s+-\w+)*|(?:ba)?sh\s+-c)\s+(["'])([\s\S]*)\1\s*$/i);
  return m ? m[2]! : null;
}

/** Звено — остановка процессов или чтение. */
function segFree(seg: string): boolean {
  const inner = wrapped(seg);
  if (inner !== null) return brakeFree(inner);
  const { prog, rest } = progOf(seg);
  if (KILL.test(prog)) return true;
  if (/^fuser$/i.test(prog)) return /(^|\s)-\w*k/.test(rest);
  // «… | ForEach-Object { Stop-Process -Id $_.OwningProcess }»: блок только из остановки и чтения
  if (/^(foreach-object|%)$/i.test(prog)) return /^\{[\s\S]*\}$/.test(rest.trim()) && brakeFree(rest.trim().slice(1, -1));
  if (!LIGHT_PROGS.test(prog)) return false;
  // find с удалением и sed на месте — уже не чтение
  if (/^find$/i.test(prog) && /(^|\s)-(delete|exec)\b/.test(rest)) return false;
  return !(/^sed$/i.test(prog) && /(^|\s)-i\b/.test(rest));
}

export function brakeFree(command: string): boolean {
  return shellParts(command).every((pipe) => pipe.every(segFree));
}

/** Оболочки, в которых Claude Code выполняет команды. cmd.exe среди них нет: им поднимают серверы MCP. */
const TOOL_SHELL = /^(bash|sh|zsh|powershell|pwsh)(\.exe)?$/i;
/** Процессы, которые есть смысл назвать владельцу: оболочки-обёртки — только когда самой программы под ними нет. */
function programs<T extends { name?: string }>(all: T[]): T[] {
  const real = all.filter((p) => p.name && !TOOL_SHELL.test(p.name) && !/^conhost/i.test(p.name));
  return real.length ? real : all;
}
/** Сколько команд запуска помнить и сколько знаков каждой. */
const CMDS_MAX = 2000;
const CMD_KEY = 4000;

/** Команда без кавычек, пробелов и знаков: в строке процесса она экранирована по-своему. */
const cmdKey = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, CMD_KEY);

/**
 * Чья это оболочка — по самой длинной известной команде в её строке. Claude Code пишет bash -c "… eval '<команда>' …", а
 * PowerShell получает -EncodedCommand (проба 2026-12-26, 2.1.358). Ту же команду давали и агент, и исполнитель — неизвестно.
 */
export function shellOrigin(cmd: string, cmds: Tree["cmds"]): Origin {
  const code = cmd.match(/-EncodedCommand\s+"?([A-Za-z0-9+/=]+)/i)?.[1];
  const at = cmd.indexOf("eval '");
  const text = cmdKey(code ? Buffer.from(code, "base64").toString("utf16le") : at >= 0 ? cmd.slice(at + 6) : cmd);
  let best = 2;
  let by: Origin = "unknown";
  for (const c of cmds) {
    if (c.key.length < best || !(at >= 0 && !code ? text.startsWith(c.key) : text.includes(c.key))) continue;
    by = c.key.length === best && by !== c.by && best > 2 ? "unknown" : c.by;
    best = c.key.length;
  }
  return by;
}

export class Resources {
  private readonly d: Required<Omit<ResourcesDeps, "file">> & { file?: string };
  private trees = new Map<string, Tree>();
  /** Бронь под недавний старт: когда и сколько ждём. Снимается выходом процесса или временем. */
  private reserves = new Map<string, { at: number; bytes: number }>();
  private history: Record<string, number[]> = {};
  /** Деревья прошлой жизни ядра (из файла): их добивают на первом тике. */
  private leftovers: Tree[] = [];
  private low = 0;
  private active = false;
  /** Кого тормозит тревога (по снимку) и кого владелец или Джарвис поставили на паузу — до возврата памяти. */
  private braked = new Set<string>();
  private paused = new Set<string>();
  private dirty = false;
  /** Порог старта из последнего тика: до него тревога держит тормоз. */
  private floorGb = 6;
  /** С какого тика процессор загружен выше CPU_BUSY_PCT без перерыва; null — не загружен. */
  private busySince: number | null = null;
  private sweeps = new Map<string, NodeJS.Timeout>();
  /** Время последнего снимка, по которому пересчитаны деревья: без исполнителей тик снимает реже. */
  private snapAt = -Infinity;

  constructor(deps: ResourcesDeps) {
    this.d = {
      machine: deps.machine,
      ...(deps.file ? { file: deps.file } : {}),
      now: deps.now ?? Date.now,
      kill: deps.kill ?? killPids,
      self: deps.self ?? [process.pid, process.ppid],
    };
    this.load();
  }

  /** Память машины сейчас (os.freemem): дёшево, на каждый вопрос; null — замер не удался. */
  mem(): Mem | null {
    return this.d.machine.mem();
  }

  /** Самые тяжёлые процессы машины и программы во многих копиях (снимок с кэшем). */
  top() {
    return this.d.machine.top();
  }

  // ---------- старт: бронь ----------

  expect(info: StartInfo): { bytes: number; from: "history" | "class" } {
    return expectBytes(info, this.history);
  }

  /** Сколько памяти забронировано под молодые запуски сейчас: ожидание минус то, что дерево уже набрало. */
  reserved(): number {
    const now = this.d.now();
    let sum = 0;
    for (const [id, r] of this.reserves) {
      if (now - r.at >= RESERVE_MS) {
        this.reserves.delete(id);
        continue;
      }
      sum += Math.max(0, r.bytes - (this.trees.get(id)?.usage?.bytes ?? 0));
    }
    return sum;
  }

  /**
   * Не хватает памяти для старта: свободно меньше порога плюс брони молодых запусков. null — стартовать можно; порог 0 —
   * проверка выключена. Брони — защита ресурса, а не потолок числа: при свободной памяти стартуют все. Замер не удался
   * — данных нет, и старт он не держит.
   */
  startShort(floorGb: number): (Mem & { reserved: number }) | null {
    if (!floorGb) return null;
    const m = this.d.machine.mem();
    if (!m) return null;
    const reserved = this.reserved();
    return m.free < floorGb * GB + reserved ? { ...m, reserved } : null;
  }

  /**
   * Процессор долго загружен: тяжёлый запуск (работа, браузер) ждёт, лёгкий (разведка, план) идёт. null — можно.
   * Это сигнал «тяжёлых не стартовать», а не потолок: загрузка спала — стартуют все.
   */
  cpuShort(info: StartInfo): { pct: number; min: number } | null {
    if (this.busySince === null || (clsOf(info.role) === "read" && !info.browser)) return null;
    const since = this.d.now() - this.busySince;
    return since >= CPU_BUSY_MS ? { pct: this.d.machine.cpuPct() ?? CPU_BUSY_PCT, min: Math.round(since / 60_000) } : null;
  }

  /** Запуск стартует: бронь под него до тех пор, пока его дерево не наберёт своё или не пройдёт RESERVE_MS. */
  reserve(runId: string, info: StartInfo) {
    this.reserves.set(runId, { at: this.d.now(), bytes: this.expect(info).bytes });
  }

  // ---------- процесс запуска ----------

  /** Run поднял процесс движка: это корень его дерева. */
  spawned(runId: string, pid: number, info: StartInfo & { worker: boolean }) {
    const prev = this.trees.get(runId);
    // Дерево прежнего процесса того же запуска ещё не снято, живо оно или уже ждёт уборки (sweep): уборка нашла бы на
    // его месте новое и вышла, поэтому его добивает ближайший снимок
    if (prev) this.leftovers.push(prev);
    clearTimeout(this.sweeps.get(runId));
    this.sweeps.delete(runId);
    this.trees.set(runId, { root: { pid, born: null, at: this.d.now() }, live: true, cls: clsOf(info.role, info.command), key: placeOf(info.cwd), members: new Map(), gone: new Map(), usage: null, peak: 0, sampled: false, worker: info.worker, cmds: [], by: new Map(), ...(info.command ? { command: runId } : {}) });
    this.dirty = true;
  }

  /**
   * Запуск остановили (кнопка владельца, stop_worker, закрытие помощника): при снятии дерева уходит и отпущенное
   * исполнителем — остановка гасит всё. Без этой отметки (сон по простою, конец работы) отпущенное остаётся владельцу.
   */
  stopping(runId: string) {
    // Остановленный не наберёт память, которую под него бронировали: бронь снимается сразу, и тогда, когда он ещё ждал старта
    this.reserves.delete(runId);
    const t = this.trees.get(runId);
    if (!t) return;
    t.stopped = true;
    // Снимок, пока дерево цело: потомки, рождённые после прошлого тика, станут известны до выхода корня
    if (t.live) void this.refresh(0);
  }

  /** Перехват пропускает команду оболочки: её процессы узнаются по ней. */
  command(runId: string, command: string, by: "flow" | "main" | "unknown") {
    const t = this.trees.get(runId);
    const key = cmdKey(command);
    if (!t || !key) return;
    t.cmds.push({ key, by });
    if (t.cmds.length > CMDS_MAX) t.cmds.shift();
  }

  /**
   * Процесс снимают ради Workflow. Сервер исполнителя мог стоять рядом, поэтому уходит только доказанно запущенное агентами
   * сценария и то, что держала сама программа; остальное живёт, и left говорит, что именно.
   */
  cutFlow(runId: string, left: (main: string[], unknown: string[]) => void) {
    const t = this.trees.get(runId);
    if (!t) return;
    t.cut = left;
    if (t.live) void this.refresh(0);
  }

  /** Происхождение процессов дерева: оболочка под корнем — по команде, остальные — от родителя. */
  private mark(t: Tree, list: readonly RawProc[]) {
    const here = new Map(list.map((p) => [p.pid, p]));
    const of = (p: RawProc): Origin => {
      const was = t.by.get(p.pid);
      if (was && Math.abs(was.born - (p.born ?? was.born)) < BORN_TOLERANCE_MS) return was.by;
      const up = p.ppid === undefined ? undefined : here.get(p.ppid);
      const by: Origin = p.pid === t.root.pid ? "own"
        : p.ppid === t.root.pid ? (TOOL_SHELL.test(p.name) ? shellOrigin(p.cmd, t.cmds) : "own")
        : up && up.pid !== p.pid && (up.born ?? 0) <= (p.born ?? 0) + 1000 ? of(up)
        : ((p.ppid === undefined ? undefined : t.by.get(p.ppid)?.by) ?? "unknown");
      t.by.set(p.pid, { born: p.born ?? t.root.at, by });
      return by;
    };
    for (const p of list) of(p);
  }

  /** Процесс запуска завершился (остановка, сон по простою, сбой): через SWEEP_GRACE_MS ядро снимает его хвосты. */
  exited(runId: string, root?: number) {
    const t = this.trees.get(runId);
    if (!t || (root !== undefined && t.root.pid !== root)) return;
    t.live = false;
    this.reserves.delete(runId);
    clearTimeout(this.sweeps.get(runId));
    const timer = setTimeout(() => void this.sweep(runId), SWEEP_GRACE_MS);
    timer.unref?.();
    this.sweeps.set(runId, timer);
  }

  /**
   * Что запуск отпустил работать отдельно и что останется после его остановки, — именами. Список не полный: процесс, чей
   * родитель вышел между двумя снимками, в дереве не виден. У остановленного запуска перечислять нечего: отпущенное уйдёт тоже.
   */
  async loose(runId: string): Promise<string[]> {
    await this.refresh(0);
    const t = this.trees.get(runId);
    const all = !t || t.stopped ? [] : [...t.members.values()].filter((m) => m.detached);
    return programs(all).map((m) => `${m.name ?? "процесс"} (PID ${m.pid})`);
  }

  /** Память дерева запуска по последнему снимку; null — дерева нет или его ещё не замерили. */
  usage(runId: string): RunUsage | null {
    return this.trees.get(runId)?.usage ?? null;
  }

  /** Все замеренные деревья: для тревоги, монитора и live_state. */
  usages(): { runId: string; usage: RunUsage; worker: boolean }[] {
    return [...this.trees].filter(([, t]) => t.usage).map(([runId, t]) => ({ runId, usage: t.usage!, worker: t.worker }));
  }

  // ---------- тик ----------

  /**
   * Нужен ли тику снимок процессов: живые исполнители, хвосты прошлой жизни или тревога — каждый тик; живы только
   * ведущие (Джарвис, помощники ждут реплики) — раз в IDLE_SNAPSHOT_MS: PowerShell-снимок стоит секунды, а простаивающий
   * ведущий памяти не набирает.
   */
  private needSnapshot(): boolean {
    if (this.leftovers.length > 0 || this.active) return true;
    const live = [...this.trees.values()].filter((t) => t.live);
    // Команда проекта — каждый тик: по её членам следующая жизнь ядра добьёт оставшееся
    if (live.some((t) => t.worker || t.cls === "command")) return true;
    return live.length > 0 && this.d.now() - this.snapAt >= IDLE_SNAPSHOT_MS;
  }

  /**
   * Тик замера (раз в TICK_MS): свободная память, тревога (два замера ниже ALARM_GB) и её конец (память вернулась выше
   * порога старта), снимок деревьев, кого тормозить. alarm — пора уведомлять (не чаще раза в 10 минут, Machine.tick).
   * Замер памяти не удался (mem null) — данных нет: счёт тревоги и её конец стоят на месте.
   */
  async tick(floorGb: number): Promise<{ alarm: boolean; mem: Mem | null; active: boolean }> {
    const { alarm, mem } = this.d.machine.tick();
    this.floorGb = floorGb;
    const cpu = this.d.machine.cpuPct();
    this.busySince = cpu !== null && cpu >= CPU_BUSY_PCT ? (this.busySince ?? this.d.now()) : null;
    const release = Math.max(floorGb, ALARM_GB) * GB;
    if (mem) {
      this.low = mem.free < ALARM_GB * GB ? this.low + 1 : 0;
      if (this.low >= ALARM_STREAK) this.active = true;
      else if (mem.free >= release) {
        this.active = false;
        this.paused.clear();
      }
    }
    if (this.needSnapshot()) await this.refresh();
    this.braked = new Set(
      this.active
        ? [
            ...brakeSet(
              [...this.trees].filter(([, t]) => t.worker && t.live).map(([runId, t]) => ({ runId, bytes: t.usage?.bytes ?? 0 })),
              mem ? release - mem.free : 0,
            ),
            ...this.paused,
          ]
        : this.paused,
    );
    this.save();
    return { alarm, mem, active: this.active };
  }

  /** Тревога идёт: свободной памяти было меньше ALARM_GB два замера подряд и она ещё не вернулась выше порога старта. */
  get alarmActive(): boolean {
    return this.active;
  }

  /** Пересчитать деревья по свежему снимку (кэш машины — один снимок на тик). */
  private async refresh(maxAgeMs?: number) {
    const snap = await this.d.machine.snapshot(maxAgeMs);
    const procs = snap.list;
    if (!procs) return;
    const at = snap.at;
    this.snapAt = Math.max(this.snapAt, at);
    // Команды прошлой жизни ведёт recover: ему ещё отвечать владельцу, сняты ли они
    const old = this.leftovers;
    this.leftovers = old.filter((t) => t.exact && t.command);
    for (const t of old) if (!this.leftovers.includes(t)) this.killTree(t, procs, at);
    for (const t of this.trees.values()) {
      const { list, rootAlive, gone } = treeOf(procs, t.root, t.members, this.d.self, { at, gone: t.gone, orphans: !t.exact });
      t.gone = gone;
      this.mark(t, list);
      if (rootAlive && t.root.born === null) t.root.born = list.find((p) => p.pid === t.root.pid)?.born ?? t.root.at;
      // Отпущенные самим исполнителем: родителя нет в дереве, а корень жив — служба, которую он оставил владельцу
      const attached = rootAlive ? new Set(treeOf(procs, t.root, new Map(), this.d.self, { at, orphans: false }).list.map((p) => p.pid)) : null;
      const next = new Map<number, Member>();
      for (const p of list.slice(0, MEMBERS_MAX)) {
        const was = t.members.get(p.pid);
        // У команды проекта отпущенного нет: перезапуск ядра снимает её целиком
        const detached = t.cls !== "command" && (was?.detached || (attached !== null && !attached.has(p.pid)));
        next.set(p.pid, { pid: p.pid, born: p.born ?? t.root.at, name: p.name, ...(detached ? { detached: true as const } : {}) });
      }
      t.members = next;
      const bytes = list.reduce((s, p) => s + p.bytes, 0);
      // Процессор дерева — по разнице процессорного времени тех же процессов между снимками, в долях всей машины и по
      // времени самих снимков. Тот же снимок из кэша (at не сдвинулся) — прежняя цифра, а не ноль
      const prev = t.cpuPrev;
      let cpu: number | null = t.usage?.cpu ?? null;
      if (!prev || at > prev.at) {
        if (prev) {
          let spent = 0;
          for (const p of list) if (p.cpu !== undefined && prev.by.has(p.pid)) spent += Math.max(0, p.cpu - prev.by.get(p.pid)!);
          cpu = Math.min(100, Math.round((spent / ((at - prev.at) * this.d.machine.cores())) * 100));
        }
        t.cpuPrev = { at, by: new Map(list.filter((p) => p.cpu !== undefined).map((p) => [p.pid, p.cpu!])) };
      }
      t.usage = { bytes, procs: list.length, top: topWord(list), detached: [...next.values()].filter((m) => m.detached).length, cpu };
      t.peak = Math.max(t.peak, bytes);
      t.sampled = true;
      this.dirty = true;
    }
  }

  // ---------- тормоз ----------

  /** Тормоз держит Bash этого запуска: идёт тревога и он среди самых тяжёлых, или его поставили на паузу. */
  isBraked(runId: string): boolean {
    return this.braked.has(runId);
  }

  brakeFree(command: string): boolean {
    return brakeFree(command);
  }

  /** Память словами для ленты и отказа: «свободно 2,1 ГБ из 64, ждём 6». */
  brakeWords(): string {
    const m = this.d.machine.mem();
    return `${m ? `свободно ${gb(m.free)} ГБ из ${gb(m.total)}` : "замер памяти сейчас не удался"}, ждём ${Math.max(this.floorGb, ALARM_GB)}`;
  }

  /** Мягкая пауза: тормоз держит запуск, пока память не вернётся выше порога (снимается тиком). */
  pause(runId: string) {
    this.paused.add(runId);
    this.braked.add(runId);
  }

  /** Запуск на мягкой паузе (кнопка владельца или pause_worker) до конца тревоги. */
  isPaused(runId: string): boolean {
    return this.paused.has(runId);
  }

  /**
   * Ждать, пока тормоз отпустит запуск: «go» — отпустил, «timeout» — память не вернулась за BRAKE_MAX_MS, «aborted» —
   * вызов отменён (остановка запуска, прерывание хода). Опрос раз в BRAKE_POLL_MS по состоянию последнего тика.
   */
  async brakeWait(runId: string, signal?: AbortSignal, maxMs = BRAKE_MAX_MS, pollMs = BRAKE_POLL_MS): Promise<"go" | "timeout" | "aborted"> {
    const until = this.d.now() + maxMs;
    while (this.braked.has(runId)) {
      if (signal?.aborted) return "aborted";
      if (this.d.now() >= until) return "timeout";
      await new Promise<void>((r) => {
        const t = setTimeout(r, pollMs);
        signal?.addEventListener("abort", () => (clearTimeout(t), r()), { once: true });
      });
    }
    return "go";
  }

  // ---------- снятие дерева ----------

  /**
   * Снять дерево завершившегося запуска по свежему снимку: всё его, кроме отпущенного самим исполнителем. Пик памяти
   * уходит в историю проекта — по нему следующему запуску бронируется память. Возвращает, сколько снято и что оставлено.
   */
  async sweep(runId: string): Promise<{ killed: number; kept: string[] }> {
    this.sweeps.delete(runId);
    const t = this.trees.get(runId);
    if (!t || t.live) return { killed: 0, kept: [] };
    const snap = await this.d.machine.snapshot(0);
    if (this.trees.get(runId) !== t) return { killed: 0, kept: [] };
    this.trees.delete(runId);
    this.reserves.delete(runId);
    this.paused.delete(runId);
    this.braked.delete(runId);
    this.notePeak(t);
    this.dirty = true;
    // Снимок не удался — чаще всего при нехватке памяти, когда хвосты и надо снять: дерево добьёт следующий удачный
    if (!snap.list) this.leftovers.push(t);
    const out = snap.list ? this.killTree(t, snap.list, snap.at) : { killed: 0, kept: [] };
    this.save();
    return out;
  }

  // ---------- команда проекта (core/actions/) ----------

  /** Дерево команды по свежему снимку; null — снимок не получен. Живых нет — дерево снято с учёта. */
  private async commandTree(runId: string, t: Tree): Promise<RawProc[] | null> {
    const snap = await this.d.machine.fresh();
    if (!snap.list) return null;
    const { list, rootAlive, gone } = treeOf(snap.list, t.root, t.members, this.d.self, { at: snap.at, gone: t.gone, orphans: !t.exact || t.seen === true });
    t.gone = t.exact && !t.seen ? new Map() : gone;
    if (rootAlive && t.exact) t.seen = true;
    if (rootAlive && t.root.born === null) t.root.born = list.find((p) => p.pid === t.root.pid)?.born ?? t.root.at;
    t.members = new Map(list.map((p) => [p.pid, { pid: p.pid, born: p.born ?? t.root.at }]));
    this.dirty = true;
    if (!list.length && this.trees.get(runId) === t) {
      this.trees.delete(runId);
      this.notePeak(t);
    }
    this.save();
    return list;
  }

  /**
   * Команда кончилась сама: что она оставила работать, именами; null — снимок не получен. Оставленное не снимается —
   * «Play.cmd» открывает игру и выходит, — но остаётся под учётом, и снять его можно (cut).
   */
  async remains(runId: string): Promise<string[] | null> {
    this.reserves.delete(runId);
    const t = this.trees.get(runId);
    if (!t) return [];
    const list = await this.commandTree(runId, t);
    const names = list && namesOf(list);
    // Осталось одно окно консоли без программы: держать его незачем
    if (list?.length && !names?.length) {
      await this.d.kill(list.map((p) => p.pid));
      this.trees.delete(runId);
    }
    return names;
  }

  /**
   * Снять дерево команды вместе с корнем и убедиться, что его нет: процесс, рождённый между снимком и снятием, уходит
   * следующим кругом. [] — снято всё; имена — что пережило; null — снимок не получен, и проверить нечем.
   */
  async cut(runId: string): Promise<string[] | null> {
    this.reserves.delete(runId);
    const t = this.trees.get(runId);
    if (!t) return [];
    let left: string[] | null = null;
    for (let i = 0; i < CUT_ROUNDS; i++) {
      const list = await this.commandTree(runId, t);
      left = list && list.map((p) => p.name);
      if (left && !left.length) return [];
      if (list && i < CUT_ROUNDS - 1) await this.d.kill(list.map((p) => p.pid));
    }
    return left;
  }

  /**
   * Снять команды, которые остались от упавшего ядра, и сказать о каждой: [] — снята и проверена, имена — что ещё живо
   * (снимается и дальше), "unknown" — корня уже нет, а его дерева ядро не видело ни разу: программы могли остаться, но
   * искать их по одному номеру родителя нельзя — номер мог достаться чужому. Снимок не получен — команды в ответе нет.
   */
  async recover(): Promise<Map<string, string[] | "unknown">> {
    const out = new Map<string, string[] | "unknown">();
    for (const t of this.leftovers.filter((x) => x.exact && x.command)) {
      const id = t.command!, known = t.root.born !== null || t.members.size > 0;
      this.leftovers = this.leftovers.filter((x) => x !== t);
      this.trees.set(id, t);
      const left = await this.cut(id);
      if (left?.length !== 0) {
        this.trees.delete(id);
        this.leftovers.push(t);
      }
      if (left) out.set(id, left.length || known || t.seen ? left : "unknown");
    }
    return out;
  }

  /** Пик памяти — в историю папки: по ней бронируется память следующего такого запуска. */
  private notePeak(t: Tree) {
    if (!t.sampled || this.d.now() - t.root.at < PEAK_MIN_MS || t.peak <= 0) return;
    const k = `${t.key}|${t.cls}`;
    this.history[k] = [...(this.history[k] ?? []), t.peak].slice(-HISTORY_N);
  }

  private killTree(t: Tree, procs: readonly RawProc[], at: number): { killed: number; kept: string[] } {
    const { list } = treeOf(procs, t.root, t.members, this.d.self, { at, gone: t.gone, orphans: !t.exact });
    this.mark(t, list);
    const by = (pid: number) => t.by.get(pid)?.by ?? "unknown";
    const loose = new Set([...t.members.values()].filter((m) => m.detached).map((m) => m.pid));
    // Отпущенный процесс и всё под ним остаются: это то, что исполнитель оставил работать владельцу. Снят Workflow — остаётся
    // всё, кроме запущенного его агентами и того, что программа держала сама
    const detached = new Set(
      t.stopped ? [] : t.cut ? list.filter((p) => by(p.pid) === "main" || by(p.pid) === "unknown" || (by(p.pid) === "own" && loose.has(p.pid))).map((p) => p.pid) : loose,
    );
    const keep = new Set<number>();
    for (let grew = true; grew; ) {
      grew = false;
      for (const p of list) if (!keep.has(p.pid) && (detached.has(p.pid) || (p.ppid !== undefined && keep.has(p.ppid)))) (keep.add(p.pid), (grew = true));
    }
    // Корень вышел сам (exited): снимок, начатый до его выхода, ещё видит его живым — не снимаем. Корень хвоста прошлой
    // жизни ядра (exact) мог пережить падение ядра — его снимаем
    const kill = list.filter((p) => !keep.has(p.pid) && (t.exact || p.pid !== t.root.pid)).map((p) => p.pid);
    if (kill.length) void this.d.kill(kill).catch(() => undefined);
    if (t.cut && !t.stopped) {
      const words = (mine: boolean) => programs(list.filter((p) => keep.has(p.pid) && (by(p.pid) === "main") === mine)).map((p) => `${p.name} (PID ${p.pid})`);
      const [main, unknown] = [words(true), words(false)];
      if (main.length || unknown.length) t.cut(main, unknown);
      t.cut = undefined;
    }
    return { killed: kill.length, kept: list.filter((p) => keep.has(p.pid)).map((p) => `${p.name} (PID ${p.pid}, ${gb(p.bytes)} ГБ)`) };
  }

  // ---------- файл учёта ----------

  private load() {
    if (!this.d.file) return;
    try {
      const j = JSON.parse(fs.readFileSync(this.d.file, "utf8")) as { history?: Record<string, unknown>; trees?: { root?: { pid?: unknown; born?: unknown; at?: unknown }; members?: unknown; command?: unknown }[] };
      for (const [k, v] of Object.entries(j.history ?? {})) if (Array.isArray(v)) this.history[k] = v.filter((x): x is number => typeof x === "number" && x > 0).slice(-HISTORY_N);
      for (const s of j.trees ?? []) {
        const pid = Number(s.root?.pid);
        if (!Number.isInteger(pid) || pid <= 0) continue;
        const members = new Map<number, Member>();
        for (const m of Array.isArray(s.members) ? s.members : []) {
          const [p, b, det] = m as [unknown, unknown, unknown];
          if (Number.isInteger(p) && typeof b === "number") members.set(p as number, { pid: p as number, born: b, ...(det ? { detached: true as const } : {}) });
        }
        this.leftovers.push({ root: { pid, born: typeof s.root?.born === "number" ? s.root.born : null, at: Number(s.root?.at) || 0 }, live: false, cls: "work", key: "", members, gone: new Map(), exact: true, usage: null, peak: 0, sampled: false, worker: true, cmds: [], by: new Map(), ...(typeof s.command === "string" ? { command: s.command } : {}) });
      }
    } catch {
      // файла ещё нет или он битый: начинаем с пустого учёта
    }
  }

  /** Записать учёт, если он менялся: деревья (их добьёт следующая жизнь ядра) и историю пиков. */
  save() {
    if (!this.d.file || !this.dirty) return;
    this.dirty = false;
    const trees = [...this.trees.values(), ...this.leftovers].map((t) => ({ root: t.root, ...(t.command ? { command: t.command } : {}), members: [...t.members.values()].map((m) => [m.pid, m.born, ...(m.detached ? [1] : [])]) }));
    try {
      writeAtomic(this.d.file, JSON.stringify({ history: this.history, trees }));
    } catch {
      // учёт — удобство: сбой записи не должен ронять тик
    }
  }
}

/**
 * Снять процессы по списку: Windows — taskkill /F пачками, остальные — SIGKILL каждому. Без /T: он идёт по родителю без
 * проверки рождения и задел бы чужой процесс на переиспользованном PID; потомков ядро считает само (treeOf).
 */
function killPids(pids: number[]): Promise<void> {
  if (process.platform !== "win32") {
    for (const p of pids) {
      try {
        process.kill(p, "SIGKILL");
      } catch {
        // уже завершился
      }
    }
    return Promise.resolve();
  }
  const batches: number[][] = [];
  for (let i = 0; i < pids.length; i += 40) batches.push(pids.slice(i, i + 40));
  return Promise.all(
    batches.map(
      (b) =>
        new Promise<void>((resolve) => {
          // Код возврата не важен: часть процессов к этому моменту уже вышла сама
          execFile("taskkill.exe", ["/F", ...b.flatMap((p) => ["/PID", String(p)])], { windowsHide: true, timeout: 20_000 }, () => resolve());
        }),
    ),
  ).then(() => undefined);
}
