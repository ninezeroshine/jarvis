// Ресурсы машины владельца: свободная память, загрузка процессора, самые тяжёлые процессы. Авария 11.12: 8–17 whisper.exe
// и 15 исполнителей с vite и Chromium съели 64 ГБ, компьютер встал. Ядро не держит число запусков (решение владельца
// 11.12), но держит ресурс: запуск ждёт при нехватке памяти, тревога — при долгой нехватке. Замер дешёвый: os.freemem()
// на каждый тик, список процессов (PowerShell на Windows, ps на остальных) — по требованию и на тике, пока у запусков
// есть процессы (core/resources.ts), с кэшем: один снимок на тик.
import os from "node:os";
import { execFile } from "node:child_process";

export const GB = 1024 ** 3;
/** Порог ожидания запуска по умолчанию, ГБ свободной физической памяти (Settings.memFloorGb). */
export const MEM_FLOOR_DEFAULT = 6;
export const MEM_FLOOR_MAX = 32;
/** Порог тревоги, ГБ: ниже два замера подряд — уведомление владельцу и строка ведущему. */
export const ALARM_GB = 3;
export const ALARM_STREAK = 2;
/** Тревога не чаще раза в столько. */
export const ALARM_GAP_MS = 10 * 60_000;
/** Тик замера в main.ts. */
export const TICK_MS = 30_000;
/**
 * Список процессов живёт столько: его снимок стоит секунды на Windows. Меньше тика: снимок идёт ~1,5 с, и кэш длиной в
 * тик брался бы через раз — ровная нагрузка рисовалась бы как 0 → 95 → 0 % (ревью 12.12).
 */
export const TOP_TTL_MS = 15_000;
const TOP_N = 5;
const CMD_MAX = 120;

/** Порог ожидания: 0 — выключено, иначе целые ГБ от 1 до MEM_FLOOR_MAX. */
export function validMemFloor(v: unknown): v is number {
  return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= MEM_FLOOR_MAX;
}

export interface Proc {
  name: string;
  pid: number;
  mb: number;
  cmd: string;
}
export interface Mem {
  free: number;
  total: number;
}

/**
 * Процесс машины в снимке: память в байтах (рабочий набор), родитель и время рождения в мс эпохи. По рождению дерево
 * запуска отличает свой процесс от чужого с тем же PID: Windows выдаёт номера заново.
 */
export interface RawProc {
  name: string;
  pid: number;
  ppid?: number;
  bytes: number;
  born?: number;
  /** Процессорное время с рождения, мс (ядро и пользователь): по разнице двух снимков — загрузка процессора деревом. */
  cpu?: number;
  cmd: string;
}

export interface MachineDeps {
  mem?: () => Mem;
  cpus?: () => os.CpuInfo[];
  /** Все процессы с памятью в байтах; сортирует и режет Machine. Подмена в проверках: настоящий список не снимается. */
  procs?: () => Promise<RawProc[]>;
  now?: () => number;
}

/** Счёт тревоги: подряд замеров ниже порога и время последней тревоги. Чистая функция — её проверяет core/checks/processes.ts. */
export interface AlarmState {
  low: number;
  lastAt: number;
}
export function alarmStep(st: AlarmState, free: number | null, now: number): boolean {
  // Нет данных (замер не удался) — ни в счёт, ни в сброс
  if (free === null) return false;
  st.low = free < ALARM_GB * GB ? st.low + 1 : 0;
  if (st.low < ALARM_STREAK || now - st.lastAt < ALARM_GAP_MS) return false;
  st.lastAt = now;
  return true;
}

export const gb = (bytes: number) => (Math.round((bytes / GB) * 10) / 10).toLocaleString("ru-RU");

/**
 * Замер памяти годен: всего больше нуля, свободно больше нуля и не больше всего. Ложная тревога 12.12 05:10: «свободно
 * 0 ГБ из 63,9» при Memory Compression 214 МБ и без событий нехватки в журнале Windows. os.freemem() — это libuv
 * uv_get_free_memory, которая при сбое GlobalMemoryStatusEx отдаёт ровно 0, а всего читается отдельным вызовом. Живая
 * машина не бывает без единого свободного байта (Windows держит резерв), поэтому 0 — сбой замера, а не нехватка.
 */
export const validMem = (m: Mem) => Number.isFinite(m.free) && Number.isFinite(m.total) && m.total > 0 && m.free > 0 && m.free <= m.total;

export class Machine {
  private readonly d: Required<MachineDeps>;
  private readonly alarm: AlarmState = { low: 0, lastAt: -Infinity };
  private cpuPrev: { idle: number; total: number } | null = null;
  private cpuLast: number | null = null;
  private snapCache: Snap | null = null;
  private snapRun: Promise<Snap> | null = null;

  constructor(deps: MachineDeps = {}) {
    this.d = {
      mem: deps.mem ?? (() => ({ free: os.freemem(), total: os.totalmem() })),
      cpus: deps.cpus ?? (() => os.cpus()),
      procs: deps.procs ?? listProcs,
      now: deps.now ?? Date.now,
    };
  }

  /**
   * Память машины сейчас; null — замер не удался (validMem), и данных нет: по нему ни тревоги, ни ожидания старта.
   * Неудачный замер повторяется один раз сразу: сбой GlobalMemoryStatusEx бывает мгновенным.
   */
  mem(): Mem | null {
    for (let i = 0; i < 2; i++) {
      const m = this.d.mem();
      if (validMem(m)) return m;
    }
    return null;
  }

  /** Тик раз в TICK_MS: замер процессора и счёт тревоги. true — пора тревожить владельца и ведущего. */
  tick(): { alarm: boolean; mem: Mem | null } {
    this.sampleCpu();
    const mem = this.mem();
    return { alarm: alarmStep(this.alarm, mem?.free ?? null, this.d.now()), mem };
  }

  /** Загрузка процессора в процентах между двумя последними тиками; null — тиков ещё не было двух. */
  cpuPct(): number | null {
    return this.cpuLast;
  }

  /** Логических процессоров: доля загрузки дерева считается от всей машины. */
  cores(): number {
    return Math.max(1, this.d.cpus().length);
  }

  private sampleCpu() {
    let idle = 0, total = 0;
    for (const c of this.d.cpus()) {
      const t = c.times;
      idle += t.idle;
      total += t.user + t.nice + t.sys + t.idle + t.irq;
    }
    const p = this.cpuPrev;
    this.cpuPrev = { idle, total };
    if (p && total > p.total) this.cpuLast = Math.round((1 - (idle - p.idle) / (total - p.total)) * 100);
  }

  /**
   * Топ-5 процессов по памяти и строка «много копий одной программы» (8–17 whisper.exe по 1,5–3 ГБ каждый в топе не видно
   * как причину, а сумма по имени видна). Кэш TOP_TTL_MS, параллельные вызовы ждут один снимок; сбой — пустой список.
   */
  async top(): Promise<{ list: Proc[]; groups: string }> {
    const all = (await this.snapshot()).list ?? [];
    const list = [...all]
      .sort((a, b) => b.bytes - a.bytes)
      .slice(0, TOP_N)
      .map((p) => ({ name: p.name, pid: p.pid, mb: Math.round(p.bytes / 2 ** 20), cmd: p.cmd.replace(/\s+/g, " ").trim().slice(0, CMD_MAX) }));
    // Группы — от трёх копий и от гигабайта: десятки svchost по 20 МБ — не причина
    const groups = copyGroups(all, 3, GB)
      .slice(0, 3)
      .map((g) => `${g.name} ×${g.n} — ${gb(g.bytes)} ГБ`)
      .join("; ");
    return { list, groups };
  }

  /**
   * Все процессы машины одним снимком и время, когда он снят (по нему считается процессор дерева: разница процессорного
   * времени делится на разницу времён снимков, а не тиков). Свежее maxAgeMs — из кэша; параллельные вызовы ждут один
   * снимок. list null — снимок не получен: дерево запуска по нему не пересчитывается (иначе сбой PowerShell выглядел бы
   * как смерть всех процессов).
   */
  snapshot(maxAgeMs = TOP_TTL_MS): Promise<Snap> {
    const now = this.d.now();
    if (this.snapCache && now - this.snapCache.at < maxAgeMs) return Promise.resolve(this.snapCache);
    this.snapRun ??= this.d
      .procs()
      .catch(() => null)
      .then((list) => {
        this.snapCache = { at: this.d.now(), list };
        this.snapRun = null;
        return this.snapCache;
      });
    return this.snapRun;
  }

  /** Снимок, начатый не раньше этого вызова: идущий сейчас мог застать процессы, которых уже нет. */
  async fresh(): Promise<Snap> {
    if (this.snapRun) await this.snapRun;
    return this.snapshot(0);
  }
}

/** Снимок процессов машины: когда снят и что в нём; list null — снимок не получен. */
export interface Snap {
  at: number;
  list: RawProc[] | null;
}

/** Программы во многих копиях: имя, число копий и сумма памяти, тяжёлые первыми. */
export function copyGroups(list: readonly RawProc[], minN: number, minBytes: number): { name: string; n: number; bytes: number }[] {
  const by = new Map<string, { n: number; bytes: number }>();
  for (const p of list) {
    const g = by.get(p.name) ?? { n: 0, bytes: 0 };
    g.n++;
    g.bytes += p.bytes;
    by.set(p.name, g);
  }
  return [...by]
    .filter(([, g]) => g.n >= minN && g.bytes >= minBytes)
    .sort((a, b) => b[1].bytes - a[1].bytes)
    .map(([name, g]) => ({ name, ...g }));
}

/** Строки топа для текста: «имя (PID n) — N МБ · команда». */
export function topLines(list: Proc[]): string {
  return list.map((p) => `- ${p.name} (PID ${p.pid}) — ${p.mb.toLocaleString("ru-RU")} МБ${p.cmd ? ` · ${p.cmd}` : ""}`).join("\n");
}

// Время рождения — FILETIME (100 нс с 1601 года): в мс эпохи его переводит listProcs. Замер 12.12 на машине владельца:
// около 1,5 с на снимок с командными строками. Без UTF-8 «→» в чьей-то командной строке выходит управляющим знаком, и JSON
// не разбирается: снимка нет вовсе.
const PS_SCRIPT =
  "[Console]::OutputEncoding=New-Object Text.UTF8Encoding $false; Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,WorkingSetSize,CreationDate,CommandLine,KernelModeTime,UserModeTime | Select-Object Name,ProcessId,ParentProcessId,WorkingSetSize,CommandLine,@{n='T';e={[double]$_.KernelModeTime+[double]$_.UserModeTime}},@{n='B';e={if($_.CreationDate){$_.CreationDate.ToFileTimeUtc()}else{0}}} | ConvertTo-Json -Compress";
const FILETIME_EPOCH_MS = 11644473600000;

/** Все процессы машины. Windows — один вызов PowerShell (CIM даёт родителя, рождение и командную строку), остальные — ps. */
function listProcs(): Promise<RawProc[]> {
  return new Promise((resolve, reject) => {
    const win = process.platform === "win32";
    const [file, args] = win ? ["powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", PS_SCRIPT]] : ["ps", ["-eo", "pid=,ppid=,rss=,etimes=,comm=,args="]];
    execFile(file, args as string[], { timeout: 20_000, windowsHide: true, maxBuffer: 32 * 2 ** 20 }, (err, out) => {
      if (err) return reject(err);
      try {
        if (win) {
          const raw = JSON.parse(out) as unknown;
          const rows = (Array.isArray(raw) ? raw : [raw]) as { Name?: string; ProcessId?: number; ParentProcessId?: number; WorkingSetSize?: number; CommandLine?: string | null; B?: number; T?: number }[];
          resolve(
            rows
              .filter((r) => r && typeof r.ProcessId === "number")
              .map((r) => ({
                name: String(r.Name ?? "?"),
                pid: r.ProcessId!,
                ppid: Number(r.ParentProcessId ?? 0),
                bytes: Number(r.WorkingSetSize ?? 0),
                ...(r.B ? { born: Math.round(Number(r.B) / 1e4 - FILETIME_EPOCH_MS) } : {}),
                ...(typeof r.T === "number" ? { cpu: r.T / 1e4 } : {}),
                cmd: r.CommandLine ?? "",
              })),
          );
        } else {
          const now = Date.now();
          resolve(
            out
              .split("\n")
              .map((l) => l.trim().match(/^(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/))
              .filter((m): m is RegExpMatchArray => !!m)
              .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), bytes: Number(m[3]) * 1024, born: now - Number(m[4]) * 1000, name: m[5]!, cmd: m[6] ?? "" })),
          );
        }
      } catch (e) {
        reject(e);
      }
    });
  });
}
