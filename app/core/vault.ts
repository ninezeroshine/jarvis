// Хранилище API-ключей владельца: %LOCALAPPDATA%\Jarvis\vault.json. Значения шифрует AES-256-GCM случайным
// мастер-ключом, мастер-ключ завёрнут DPAPI (CurrentUser) через штатный powershell.exe — один вызов за жизнь ядра.
// Расшифрованные значения живут только в памяти ядра: их не отдаёт ни один ответ, результат инструмента или журнал.
// Значение приходит только из формы владельца (добавление, замена) и уходит только строкой в .env проекта.
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { alive, writeAtomic } from "./files.ts";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from "node:crypto";
import { ENV_FILE, ENV_NAME, badValue, defaultEnvFile, getVar, gitProblem, gitProblemAsync, multilineVar, readEnvText, removeVar, setVar } from "./envfile.ts";
import { fail as err } from "./errors.ts";
import { MIN_SECRET, setVaultSecrets } from "./redact.ts";
import type { Project } from "./projects.ts";

type Box = { iv: string; tag: string; ct: string };
interface KeyRec {
  id: string;
  name: string;
  service: string;
  label: string;
  createdAt: number;
  updatedAt: number;
  /** Дата окончания ГГГГ-ММ-ДД. Не секрет, хранится открыто; в записях до 2026-11-21 поля нет — «без срока». */
  expiresAt?: string | null;
  box: Box;
  /** Прежние значения (зашифрованы): их строки ещё могут лежать в проектах, их маскируем и убираем как свои. */
  prev?: Box[];
}
interface Grant { keyId: string; projectId: string; project: string; dir: string; file: string; varName: string; at: number }
interface VaultFile { v: 1; master: string; keys: KeyRec[]; grants: Grant[] }

export type VaultState = "empty" | "loading" | "ready" | "locked";
/**
 * ok — на месте; old — в файле прежнее значение этого ключа; changed — другое значение (правили руками);
 * missing — строки нет; no-file — файла нет; exposed — файл больше не закрыт от git; unreadable — файл не в UTF-8.
 */
export type GrantStatus = "ok" | "old" | "changed" | "missing" | "no-file" | "exposed" | "unreadable" | "unknown";
export interface GrantView { projectId: string; project: string; file: string; varName: string; at: number; status: GrantStatus; problem?: string }
export interface KeyView {
  id: string;
  name: string;
  service: string;
  label: string;
  createdAt: number;
  updatedAt: number;
  expiresAt: string | null;
  /** Сколько дней осталось по местной дате: 0 — истекает сегодня, меньше нуля — истёк; null — без срока. */
  daysLeft: number | null;
  tail?: string;
  grants: GrantView[];
}
export interface GrantPlan {
  keyId: string;
  keyName: string;
  projectId: string;
  project: string;
  dir: string;
  file: string;
  varName: string;
  /** Что сейчас в файле под этим именем: ничего, это же значение, прежнее значение этого ключа, ключ Jarvis или чужая строка. */
  existing: "none" | "same" | "old" | "jarvis" | "foreign";
  /** Имя ключа Jarvis, чью строку заменит выдача. */
  replacesKey?: string;
  /** Причина отказа (git); null — писать можно. */
  problem: string | null;
}
export interface LineResult { project: string; file: string; result: string }

/** Разрешение привязано ко всему, что видел владелец на карточке: ключ, проект, файл, переменная и что там лежит. */
export const grantTicket = (p: GrantPlan) => `grant|${p.keyId}|${p.projectId}|${p.file}|${p.varName}|${p.existing}`;

/** Сколько прежних значений помнить на ключ: старше — их строки уже давно должны быть заменены. */
const PREV_MAX = 10;
/** «Истекает скоро» — 14 дней и меньше. */
export const EXPIRY_SOON = 14;

// ---------- срок действия ----------

/** Проверить дату ГГГГ-ММ-ДД (настоящий день календаря). Мусор — ошибка с понятным текстом. */
export function parseDay(s: unknown): string {
  const m = typeof s === "string" ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim()) : null;
  const bad = () => err("Дата окончания — в формате ГГГГ-ММ-ДД, например 2027-03-31");
  if (!m) throw bad();
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(y, mo - 1, d);
  if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) throw bad();
  return m[0];
}

/** Дней до даты окончания по местному календарю: сегодня — 0, завтра — 1, вчера — −1; без срока — null. */
export function daysLeft(expiresAt: string | null | undefined, today: Date = new Date()): number | null {
  if (!expiresAt) return null;
  const [y, m, d] = parseDay(expiresAt).split("-").map(Number) as [number, number, number];
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / 86400e3);
}

/** Срок словами — для Джарвиса и итогов. */
export function expiryText(expiresAt: string | null | undefined, today: Date = new Date()): string {
  const n = daysLeft(expiresAt, today);
  if (n === null) return "без срока";
  if (n < 0) return `истёк ${expiresAt} (${-n} дн. назад)`;
  if (n === 0) return `истекает сегодня, ${expiresAt}`;
  return `до ${expiresAt}, осталось ${n} дн.${n <= EXPIRY_SOON ? " — истекает скоро" : ""}`;
}

/** Необязательная дата из формы: пусто или null — без срока. */
const optDay = (v: unknown): string | null => (v === null || v === undefined || (typeof v === "string" && !v.trim()) ? null : parseDay(v));

// ---------- DPAPI ----------

export interface Protector {
  protect(b: Buffer): Promise<Buffer>;
  unprotect(b: Buffer): Promise<Buffer>;
}

const PS = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");

/** Данные только через stdin: в командной строке процесса их видно другим процессам. */
function psDpapi(op: "Protect" | "Unprotect", data: Buffer): Promise<Buffer> {
  const script =
    "$ErrorActionPreference='Stop'; Add-Type -AssemblyName System.Security; " +
    "$b=[Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); " +
    `[Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${op}($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser))`;
  return new Promise((resolve, reject) => {
    const child = execFile(PS, ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 30e3, windowsHide: true }, (e, stdout) => {
      if (e) return reject(new Error(`DPAPI: ${op === "Protect" ? "не удалось завернуть" : "не удалось развернуть"} мастер-ключ`));
      const out = Buffer.from(String(stdout).trim(), "base64");
      if (!out.length) return reject(new Error("DPAPI: пустой ответ"));
      resolve(out);
    });
    child.stdin?.end(data.toString("base64"));
  });
}

export const dpapi: Protector = { protect: (b) => psDpapi("Protect", b), unprotect: (b) => psDpapi("Unprotect", b) };

// ---------- AES-256-GCM ----------

function seal(key: Buffer, plain: string, aad: string): Box {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv, { authTagLength: 16 });
  c.setAAD(Buffer.from(aad, "utf8"));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return { iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), ct: ct.toString("base64") };
}

function unseal(key: Buffer, box: Box, aad: string): string {
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"), { authTagLength: 16 });
  d.setAAD(Buffer.from(aad, "utf8"));
  d.setAuthTag(Buffer.from(box.tag, "base64"));
  return Buffer.concat([d.update(Buffer.from(box.ct, "base64")), d.final()]).toString("utf8");
}

const prevAad = (id: string) => `${id}:prev`;

/** scrypt по OWASP Password Storage Cheat Sheet (сверено 2026-11-21): N=2^17, r=8, p=1. 128 МБ памяти — maxmem поднят. */
const KDF = { N: 2 ** 17, r: 8, p: 1 };
function kdf(password: string, salt: Buffer, k: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) =>
    scrypt(password, salt, 32, { N: k.N, r: k.r, p: k.p, maxmem: 256 * 1024 * 1024 }, (e, key) => (e ? reject(err("Не удалось вывести ключ из пароля")) : resolve(key))),
  );
}

const cleanText = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** Значение из формы: обрезанное, годное для строки .env и достаточно длинное, чтобы его можно было маскировать. */
function cleanValue(v: unknown): string {
  const value = typeof v === "string" ? v.trim() : "";
  const bad = badValue(value);
  if (bad) throw err(bad);
  if (value.length < MIN_SECRET) throw err(`Значение короче ${MIN_SECRET} символов не похоже на ключ API, и скрыть его в ответах надёжно нельзя — слишком короткое значение совпало бы с обычными словами`);
  return value;
}

/** Записать .env проекта. Причина, если не вышло (файл только для чтения или занят): один такой файл не обрывает остальные. */
function writeEnv(abs: string, text: string): string | null {
  try {
    fs.writeFileSync(abs, text);
    return null;
  } catch (e) {
    return `файл не записан (${(e as NodeJS.ErrnoException).code ?? "ошибка"}) — не трогал`;
  }
}

// ---------- один экземпляр ----------

/**
 * Признак, что хранилище открыто этим ядром: файл с номером процесса в папке данных. Второе ядро (другой порт,
 * dev-сервер) хранилище не открывает — иначе две копии в памяти затирали бы записи друг друга. Признак мёртвого
 * процесса после аварийного выхода перехватывается. ponytail: номер процесса может достаться другому процессу —
 * тогда ядро откажет зря, и признак достаточно удалить; проверку имени процесса добавлять, если это случится.
 */
export function claimLock(file: string, pid = process.pid): { ok: true } | { ok: false; pid: number } {
  try {
    const other = Number(fs.readFileSync(file, "utf8").trim());
    if (Number.isInteger(other) && other > 0 && other !== pid && alive(other)) return { ok: false, pid: other };
  } catch {
    // признака нет
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, String(pid));
  return { ok: true };
}

/** Снять свой признак при выходе. Чужой не трогаем. */
export function releaseLock(file: string, pid = process.pid) {
  try {
    if (Number(fs.readFileSync(file, "utf8").trim()) === pid) fs.rmSync(file);
  } catch {
    // уже снят
  }
}

// ---------- хранилище ----------

export class Vault {
  readonly file: string;
  state: VaultState = "empty";
  /** Понятная причина, почему хранилище не открылось. */
  lockReason: string | null = null;
  onChange?: () => void;
  private prot: Protector;
  private data: VaultFile | null = null;
  private master: Buffer | null = null;
  private values = new Map<string, string>();
  private prevs = new Map<string, string[]>();
  private chain: Promise<unknown> = Promise.resolve();
  /** Состояние последней удачной записи: к нему память возвращается, когда новая на диск не легла. */
  private kept = this.copy();

  constructor(file: string, prot: Protector = dpapi) {
    this.file = file;
    this.prot = prot;
  }

  /** Хранилище открыто другим ядром: это ядро его не читает и не пишет, все операции — отказ с причиной. */
  blocked: string | null = null;
  block(reason: string) {
    this.blocked = reason;
    this.state = "locked";
    this.lockReason = reason;
  }

  /** Открыть файл, если он есть. Файла нет — хранилище пустое, DPAPI не вызывается. */
  async open(): Promise<void> {
    if (this.blocked) return;
    if (!fs.existsSync(this.file)) {
      this.state = "empty";
      return;
    }
    this.state = "loading";
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8")) as VaultFile;
      if (raw?.v !== 1 || typeof raw.master !== "string" || !Array.isArray(raw.keys) || !Array.isArray(raw.grants)) throw new Error("format");
      this.data = raw;
      const master = await this.prot.unprotect(Buffer.from(raw.master, "base64"));
      if (master.length !== 32) throw new Error("master");
      for (const k of raw.keys) {
        this.values.set(k.id, unseal(master, k.box, k.id));
        this.prevs.set(k.id, (k.prev ?? []).map((b) => unseal(master, b, prevAad(k.id))));
      }
      this.master = master;
      this.state = "ready";
      this.lockReason = null;
    } catch {
      this.values.clear();
      this.prevs.clear();
      this.master = null;
      this.state = "locked";
      this.lockReason =
        "Хранилище не открылось: Windows не развернула мастер-ключ. Так бывает на другой учётной записи или после переустановки — тогда восстанови ключи из резервной копии. Если это разовый сбой PowerShell, нажми «Повторить».";
    }
    this.publish();
  }

  /** Операции записи идут по одной: две формы подряд не создадут два мастер-ключа и не потеряют запись. */
  private serial<T>(fn: () => Promise<T> | T): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  private copy() {
    return {
      data: structuredClone(this.data), master: this.master, state: this.state, lockReason: this.lockReason,
      values: new Map(this.values), prevs: new Map([...this.prevs].map(([id, list]) => [id, [...list]])),
    };
  }

  private publish() {
    this.kept = this.copy();
    setVaultSecrets([...this.values.values(), ...[...this.prevs.values()].flat()]);
    this.onChange?.();
  }

  /**
   * Записать хранилище. Не записалось — память возвращается к тому, что на диске: иначе ключ, о котором владельцу сказано
   * «не сохранён», остался бы в списке до перезапуска, а повтор завёл бы второй такой же.
   */
  private save() {
    try {
      writeAtomic(this.file, JSON.stringify(this.data));
    } catch (e) {
      Object.assign(this, this.kept);
      this.kept = this.copy();
      throw e;
    }
  }

  private need(): { data: VaultFile; master: Buffer } {
    if (this.state === "locked") throw err(this.lockReason ?? "Хранилище не открывается", 409);
    if (this.state === "loading") throw err("Хранилище ещё открывается, повтори через секунду", 409);
    if (!this.data || !this.master) throw err("Ключей пока нет", 404);
    return { data: this.data, master: this.master };
  }

  private async ensureMaster(): Promise<{ data: VaultFile; master: Buffer }> {
    if (this.state === "empty") {
      const master = randomBytes(32);
      const wrapped = await this.prot.protect(master);
      this.data = { v: 1, master: wrapped.toString("base64"), keys: [], grants: [] };
      this.master = master;
      this.state = "ready";
    }
    return this.need();
  }

  /** Значение в файле — наше: текущее или одно из прежних значений этого ключа. */
  private ours(keyId: string, cur: string | null): boolean {
    return cur !== null && (cur === this.values.get(keyId) || (this.prevs.get(keyId) ?? []).includes(cur));
  }

  // ---------- чтение ----------

  /**
   * Список без значений. Хвост из 4 символов — только для панели и только у значений от 20 символов.
   * Истёкшие и скоро истекающие — наверху. git проверяется параллельно и без блокировки ядра.
   */
  async list(forPanel: boolean, today: Date = new Date()): Promise<KeyView[]> {
    if (!this.data) return [];
    const data = this.data;
    const views = await Promise.all(
      data.keys.map(async (k) => {
        const v = this.values.get(k.id);
        const tail = forPanel && v && v.length >= 20 ? v.slice(-4) : undefined;
        const grants = await Promise.all(data.grants.filter((g) => g.keyId === k.id).map((g) => this.grantView(g)));
        return {
          id: k.id, name: k.name, service: k.service, label: k.label, createdAt: k.createdAt, updatedAt: k.updatedAt,
          expiresAt: k.expiresAt ?? null, daysLeft: daysLeft(k.expiresAt, today),
          ...(tail ? { tail } : {}),
          grants,
        };
      }),
    );
    const urgent = (k: KeyView) => (k.daysLeft !== null && k.daysLeft <= EXPIRY_SOON ? k.daysLeft : Infinity);
    return views.sort((a, b) => urgent(a) - urgent(b));
  }

  private async grantView(g: Grant): Promise<GrantView> {
    const base = { projectId: g.projectId, project: g.project, file: g.file, varName: g.varName, at: g.at };
    const value = this.values.get(g.keyId);
    if (value === undefined) return { ...base, status: "unknown" };
    let text: string | null;
    try {
      text = readEnvText(path.join(g.dir, g.file));
    } catch (e) {
      return { ...base, status: "unreadable", problem: (e as Error).message };
    }
    if (text === null) return { ...base, status: "no-file" };
    const cur = getVar(text, g.varName);
    if (cur === null) return { ...base, status: "missing" };
    const problem = await gitProblemAsync(g.dir, g.file);
    if (problem) return { ...base, status: "exposed", problem };
    return { ...base, status: cur === value ? "ok" : this.ours(g.keyId, cur) ? "old" : "changed" };
  }

  /** Ключи, истёкшие или истекающие в ближайшие 14 дней: только имя и дата — для живого состояния Джарвиса. */
  expiring(today: Date = new Date()): { name: string; expiresAt: string; daysLeft: number }[] {
    const out: { name: string; expiresAt: string; daysLeft: number }[] = [];
    for (const k of this.data?.keys ?? []) {
      const n = daysLeft(k.expiresAt, today);
      if (n !== null && n <= EXPIRY_SOON) out.push({ name: k.name, expiresAt: k.expiresAt!, daysLeft: n });
    }
    return out.sort((a, b) => a.daysLeft - b.daysLeft);
  }

  /** Ключ по id или по имени переменной (без учёта регистра). Имя у нескольких ключей — просим id. */
  findKey(ref: string): KeyRec {
    const keys = this.data?.keys ?? [];
    const r = ref.trim();
    const byId = keys.find((k) => k.id === r);
    if (byId) return byId;
    const byName = keys.filter((k) => k.name.toLowerCase() === r.toLowerCase());
    if (byName.length === 1) return byName[0]!;
    if (byName.length > 1) throw err(`Ключей с именем ${r} несколько — укажи id из списка`);
    throw err(`Ключ «${r}» не найден в хранилище`, 404);
  }

  /**
   * Значение ключа для запроса, который делает само ядро (голосовой ввод зовёт ElevenLabs). Не для ответов, журналов
   * и событий: вызывающий код кладёт значение только в заголовок исходящего запроса к сервису ключа.
   * Из подходящих берётся непросроченный, обновлённый последним; срок «сегодня» ещё годен.
   */
  secretFor(
    match: (k: { name: string; service: string }) => boolean,
    today: Date = new Date(),
  ): { state: "ok"; name: string; value: string } | { state: "none" } | { state: "expired"; name: string; expiresAt: string } {
    if (this.state === "locked" || this.state === "loading") this.need();
    const found = (this.data?.keys ?? []).filter((k) => this.values.has(k.id) && match(k)).sort((a, b) => b.updatedAt - a.updatedAt);
    const live = found.find((k) => (daysLeft(k.expiresAt, today) ?? 0) >= 0);
    if (live) return { state: "ok", name: live.name, value: this.values.get(live.id)! };
    const old = found[0];
    return old ? { state: "expired", name: old.name, expiresAt: old.expiresAt! } : { state: "none" };
  }

  /** Что сделает выдача: какой файл, какая переменная, что там уже есть и не уедет ли файл в git. */
  plan(keyRef: string, project: Project, file?: string, varName?: string): GrantPlan {
    this.need();
    const k = this.findKey(keyRef);
    const dir = project.path;
    if (project.kind !== "documents" || !dir || !fs.existsSync(dir)) throw err("Выдача — только проектам из папок проектов, у которых папка на месте", 404);
    const f = file?.trim() || defaultEnvFile(dir);
    if (!ENV_FILE.test(f)) throw err("Файл выдачи — только .env или .env.<имя> в корне проекта");
    const vn = varName?.trim() || k.name;
    if (!ENV_NAME.test(vn)) throw err("Имя переменной — латиница, цифры и подчёркивание, с буквы");
    const text = readEnvText(path.join(dir, f));
    const cur = text === null ? null : getVar(text, vn);
    let existing: GrantPlan["existing"] = "none";
    let replacesKey: string | undefined;
    if (cur !== null) {
      if (cur === this.values.get(k.id)) existing = "same";
      else if (this.ours(k.id, cur)) existing = "old";
      else {
        const other = this.data!.grants.find((g) => g.keyId !== k.id && g.dir === dir && g.file === f && g.varName === vn && this.ours(g.keyId, cur));
        if (other) {
          existing = "jarvis";
          replacesKey = this.data!.keys.find((x) => x.id === other.keyId)?.name;
        } else existing = "foreign";
      }
    }
    const problem = text !== null && multilineVar(text, vn) ? `В ${f} значение ${vn} многострочное — замени его вручную: построчная замена оставила бы хвост прежнего значения` : gitProblem(dir, f);
    return { keyId: k.id, keyName: k.name, projectId: project.id, project: project.name, dir, file: f, varName: vn, existing, ...(replacesKey ? { replacesKey } : {}), problem };
  }

  // ---------- запись ----------

  add(input: { name: unknown; service?: unknown; label?: unknown; value: unknown; expiresAt?: unknown }): Promise<KeyView> {
    return this.serial(async () => {
      const name = cleanText(input.name, 100);
      if (!ENV_NAME.test(name)) throw err("Имя ключа — как имя переменной: латиница, цифры и подчёркивание, с буквы (например OPENAI_API_KEY)");
      const value = cleanValue(input.value);
      const expiresAt = optDay(input.expiresAt);
      const { data, master } = await this.ensureMaster();
      const id = randomUUID().slice(0, 8);
      const now = Date.now();
      data.keys.push({ id, name, service: cleanText(input.service, 60), label: cleanText(input.label, 120), createdAt: now, updatedAt: now, expiresAt, box: seal(master, value, id) });
      this.values.set(id, value);
      this.prevs.set(id, []);
      this.save();
      this.publish();
      return (await this.list(true)).find((k) => k.id === id)!;
    });
  }

  /**
   * Метаданные без значения: имя, сервис, метка, срок. Меняются только переданные поля. Значение через этот путь
   * не проходит. Выдачи и разрешения карточек привязаны к id ключа, поэтому переименование их не ломает;
   * имя переменной в .env уже выданных проектов остаётся прежним (оно хранится в выдаче).
   */
  setMeta(keyRef: string, input: { name?: unknown; service?: unknown; label?: unknown; expiresAt?: unknown }): Promise<{ name: string; service: string; label: string; expiresAt: string | null }> {
    return this.serial(() => {
      this.need();
      const k = this.findKey(keyRef);
      // Сначала проверить всё, потом менять: ошибка в одном поле не оставляет запись полуизменённой
      const name = input.name === undefined ? k.name : cleanText(input.name, 100);
      if (!ENV_NAME.test(name)) throw err("Имя ключа — как имя переменной: латиница, цифры и подчёркивание, с буквы (например OPENAI_API_KEY)");
      const expiresAt = input.expiresAt === undefined ? (k.expiresAt ?? null) : optDay(input.expiresAt);
      k.name = name;
      if (input.service !== undefined) k.service = cleanText(input.service, 60);
      if (input.label !== undefined) k.label = cleanText(input.label, 120);
      k.expiresAt = expiresAt;
      this.save();
      this.publish();
      return { name: k.name, service: k.service, label: k.label, expiresAt: k.expiresAt };
    });
  }

  /**
   * Новое значение — только из формы владельца. Прежнее уходит в зашифрованный список прежних значений:
   * его строки в проектах остаются «своими» для замены, отзыва и удаления. updateGrants — переписать их сразу.
   * Срок относится к значению, поэтому замена ставит новый срок (пусто — без срока).
   */
  replace(keyRef: string, valueIn: unknown, updateGrants: boolean, expiresAtIn?: unknown): Promise<LineResult[]> {
    return this.serial(async () => {
      const { data, master } = this.need();
      const k = this.findKey(keyRef);
      const value = cleanValue(valueIn);
      const expiresAt = optDay(expiresAtIn);
      const old = this.values.get(k.id);
      const prev = (this.prevs.get(k.id) ?? []).filter((x) => x !== value && x !== old);
      if (old !== undefined && old !== value) prev.unshift(old);
      prev.splice(PREV_MAX);
      // Сначала хранилище, потом файлы проектов: наоборот сбой записи оставил бы в .env значение, которого хранилище не
      // знает, — без маскировки и с пометкой «изменена вручную»
      k.box = seal(master, value, k.id);
      k.prev = prev.map((x) => seal(master, x, prevAad(k.id)));
      k.expiresAt = expiresAt;
      k.updatedAt = Date.now();
      this.values.set(k.id, value);
      this.prevs.set(k.id, prev);
      this.save();
      this.publish();
      const results: LineResult[] = [];
      for (const g of data.grants.filter((x) => x.keyId === k.id)) {
        const r = (result: string) => results.push({ project: g.project, file: g.file, result });
        if (!updateGrants) {
          r("осталось прежнее значение — панель покажет его как «старое значение»; обнови или отзови выдачу");
          continue;
        }
        const abs = path.join(g.dir, g.file);
        let text: string | null;
        try {
          text = readEnvText(abs);
        } catch (e) {
          r((e as Error).message);
          continue;
        }
        const cur = text === null ? null : getVar(text, g.varName);
        if (cur === null) r("строки нет — не трогал");
        else if (cur === value) r("уже было новое значение");
        else if (cur !== old && !prev.includes(cur)) r("строка изменена вручную — не трогал");
        else if (await gitProblemAsync(g.dir, g.file)) r("файл больше не закрыт от git — не трогал");
        else {
          r(writeEnv(abs, setVar(text!, g.varName, value)) ?? "обновлён");
        }
      }
      return results;
    });
  }

  /** Строку с нашим значением (текущим или прежним) убираем; изменённую руками не трогаем и говорим об этом. */
  private removeLine(g: Grant): { result: string; kept?: true } {
    const abs = path.join(g.dir, g.file);
    let text: string | null;
    try {
      text = readEnvText(abs);
    } catch (e) {
      return { result: (e as Error).message };
    }
    if (text === null) return { result: "файла нет" };
    const cur = getVar(text, g.varName);
    if (cur === null) return { result: "строки уже нет" };
    if (!this.ours(g.keyId, cur)) return { result: "строка изменена вручную — не трогал" };
    const failed = writeEnv(abs, removeVar(text, g.varName).text);
    if (failed) return { result: `${failed}, строка с ключом осталась`, kept: true };
    return { result: cur === this.values.get(g.keyId) ? "строка убрана" : "строка с прежним значением убрана" };
  }

  /** Удаление ключа: строки из всех проектов, затем сам ключ вместе с прежними значениями. */
  remove(keyRef: string): Promise<{ results: LineResult[]; reminder: string }> {
    return this.serial(() => {
      const { data } = this.need();
      const k = this.findKey(keyRef);
      const results = data.grants.filter((g) => g.keyId === k.id).map((g) => ({ project: g.project, file: g.file, result: this.removeLine(g).result }));
      data.keys = data.keys.filter((x) => x.id !== k.id);
      data.grants = data.grants.filter((g) => g.keyId !== k.id);
      this.values.delete(k.id);
      this.prevs.delete(k.id);
      this.save();
      this.publish();
      return { results, reminder: `Отзови ключ ${k.name}${k.service ? ` в кабинете ${k.service}` : ""}: из файлов он убран, но у сервиса ещё действует.` };
    });
  }

  /**
   * Выдать ключ проекту. Отказ, если файл не закрыт от git. Чужую строку или строку другого ключа
   * заменяет только с replaceForeign — его ставит клик владельца после предпросмотра или карточки.
   */
  grant(keyRef: string, project: Project, opts: { file?: string; varName?: string; replaceForeign?: boolean } = {}): Promise<{ plan: GrantPlan; result: string }> {
    return this.serial(() => {
      const plan = this.plan(keyRef, project, opts.file, opts.varName);
      if (plan.problem) throw err(plan.problem, 409);
      if ((plan.existing === "foreign" || plan.existing === "jarvis") && !opts.replaceForeign)
        throw err(`Переменная ${plan.varName} уже есть в ${plan.file} — подтверди замену`, 409);
      const abs = path.join(plan.dir, plan.file);
      const failed = plan.existing === "same" ? null : writeEnv(abs, setVar(readEnvText(abs) ?? "", plan.varName, this.values.get(plan.keyId)!));
      if (failed) throw err(`${plan.file}: ${failed}`, 409);
      const data = this.data!;
      const same = (g: Grant) => g.dir === plan.dir && g.file === plan.file && g.varName === plan.varName;
      data.grants = data.grants.filter((g) => !same(g));
      data.grants.push({ keyId: plan.keyId, projectId: plan.projectId, project: plan.project, dir: plan.dir, file: plan.file, varName: plan.varName, at: Date.now() });
      this.save();
      this.publish();
      const result = {
        same: "уже было на месте",
        none: "строка добавлена",
        old: "прежнее значение заменено новым",
        jarvis: `строка ключа ${plan.replacesKey ?? "Jarvis"} заменена`,
        foreign: "существующая строка заменена",
      }[plan.existing];
      return { plan, result };
    });
  }

  revoke(keyRef: string, projectId: string, file?: string): Promise<LineResult[]> {
    return this.serial(() => {
      const { data } = this.need();
      const k = this.findKey(keyRef);
      const mine = data.grants.filter((g) => g.keyId === k.id && g.projectId === projectId && (!file || g.file === file));
      if (!mine.length) throw err(`Ключ ${k.name} этому проекту не выдан`, 404);
      const lines = mine.map((g) => ({ g, ...this.removeLine(g) }));
      const results = lines.map(({ g, result }) => ({ project: g.project, file: g.file, result }));
      // Строка осталась в файле — выдача остаётся в списке: отзыв можно повторить
      const gone = new Set(lines.filter((x) => !x.kept).map((x) => x.g));
      data.grants = data.grants.filter((g) => !gone.has(g));
      this.save();
      this.publish();
      return results;
    });
  }

  /** Выдачи ключа проекту — для карточки отзыва. */
  grantsOf(keyId: string, projectId: string): { file: string; varName: string }[] {
    return (this.data?.grants ?? []).filter((g) => g.keyId === keyId && g.projectId === projectId).map((g) => ({ file: g.file, varName: g.varName }));
  }

  // ---------- резервная копия ----------

  /** Копия под паролем пишется файлом в dir; наружу уходит только путь. */
  exportTo(password: unknown, dir: string): Promise<string> {
    return this.serial(async () => {
      const { data } = this.need();
      if (typeof password !== "string" || password.length < 12) throw err("Пароль копии — от 12 символов");
      const payload = JSON.stringify({
        keys: data.keys.map((k) => ({
          id: k.id, name: k.name, service: k.service, label: k.label, createdAt: k.createdAt, updatedAt: k.updatedAt, expiresAt: k.expiresAt ?? null,
          value: this.values.get(k.id), prev: this.prevs.get(k.id) ?? [],
        })),
        grants: data.grants,
      });
      const salt = randomBytes(16);
      const key = await kdf(password, salt, KDF);
      const box = seal(key, payload, "jarvis-keys");
      const out = JSON.stringify({ format: "jarvis-keys", v: 1, kdf: { name: "scrypt", ...KDF, salt: salt.toString("base64") }, ...box });
      fs.mkdirSync(dir, { recursive: true });
      const day = new Date().toISOString().slice(0, 10);
      for (let i = 1; i < 100; i++) {
        const f = path.join(dir, `jarvis-keys-${day}${i > 1 ? `-${i}` : ""}.json`);
        try {
          fs.writeFileSync(f, out, { flag: "wx" });
          return f;
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw err("Не удалось записать файл копии", 500);
        }
      }
      throw err("Слишком много копий за день в этой папке", 409);
    });
  }

  /**
   * Восстановление из копии: добавляет ключи, которых нет (по id), и их выдачи. Хранилище, которое не открывается
   * на этой учётной записи, откладывается рядом (vault.broken-<время>.json) и заводится заново.
   */
  importFrom(blob: unknown, password: unknown, dirOf?: (projectId: string) => string | null): Promise<{ added: number; skipped: number }> {
    return this.serial(async () => {
      // Хранилище другого ядра не откладываем в сторону: оно исправно, просто открыто не здесь
      if (this.blocked) throw err(this.blocked, 409);
      if (typeof blob !== "string" || typeof password !== "string") throw err("Нужны файл копии и пароль");
      let f: any;
      try {
        f = JSON.parse(blob);
      } catch {
        throw err("Это не файл копии ключей Jarvis");
      }
      const k = f?.kdf;
      const pow2 = (n: unknown) => Number.isInteger(n) && (n as number) > 0 && ((n as number) & ((n as number) - 1)) === 0;
      if (f?.format !== "jarvis-keys" || f.v !== 1 || k?.name !== "scrypt" || typeof k.salt !== "string" || typeof f.iv !== "string" || typeof f.tag !== "string" || typeof f.ct !== "string")
        throw err("Это не файл копии ключей Jarvis");
      if (!pow2(k.N) || k.N < 2 ** 14 || k.N > 2 ** 20 || !Number.isInteger(k.r) || k.r < 8 || k.r > 16 || !Number.isInteger(k.p) || k.p < 1 || k.p > 4) throw err("Параметры копии вне допустимых границ");
      let payload: { keys: any[]; grants: any[] };
      try {
        const key = await kdf(password, Buffer.from(k.salt, "base64"), { N: k.N, r: k.r, p: k.p });
        payload = JSON.parse(unseal(key, { iv: f.iv, tag: f.tag, ct: f.ct }, "jarvis-keys"));
      } catch {
        throw err("Пароль не подходит или файл копии повреждён");
      }
      if (this.state === "locked") {
        // файла может уже не быть: его отложила прошлая попытка, а новое хранилище не записалось
        if (fs.existsSync(this.file)) fs.renameSync(this.file, this.file.replace(/\.json$/, `.broken-${Date.now()}.json`));
        Object.assign(this, { data: null, master: null, state: "empty", lockReason: null });
        this.values.clear();
        this.prevs.clear();
      }
      const { data, master } = await this.ensureMaster();
      const usable = (v: unknown): v is string => typeof v === "string" && !badValue(v) && v.length >= MIN_SECRET;
      const day = (v: unknown) => {
        try {
          return optDay(v);
        } catch {
          return null;
        }
      };
      let added = 0, skipped = 0;
      for (const x of Array.isArray(payload.keys) ? payload.keys : []) {
        const ok = typeof x?.id === "string" && /^[\w-]{1,40}$/.test(x.id) && usable(x.value) && ENV_NAME.test(String(x.name));
        if (!ok || data.keys.some((y) => y.id === x.id)) {
          skipped++;
          continue;
        }
        const prev = (Array.isArray(x.prev) ? x.prev : []).filter(usable).slice(0, PREV_MAX) as string[];
        data.keys.push({
          id: x.id, name: x.name, service: cleanText(x.service, 60), label: cleanText(x.label, 120),
          createdAt: Number(x.createdAt) || Date.now(), updatedAt: Number(x.updatedAt) || Date.now(), expiresAt: day(x.expiresAt),
          box: seal(master, x.value, x.id), prev: prev.map((p) => seal(master, p, prevAad(x.id))),
        });
        this.values.set(x.id, x.value);
        this.prevs.set(x.id, prev);
        added++;
        // Папку выдачи берём из списка проектов ядра по id, а не из файла копии; без списка — только существующую папку
        for (const g of Array.isArray(payload.grants) ? payload.grants : []) {
          if (g?.keyId !== x.id || !ENV_FILE.test(String(g.file)) || !ENV_NAME.test(String(g.varName))) continue;
          const dir = dirOf ? dirOf(String(g.projectId)) : typeof g.dir === "string" && fs.existsSync(g.dir) ? g.dir : null;
          if (dir) data.grants.push({ keyId: x.id, projectId: String(g.projectId), project: String(g.project), dir, file: g.file, varName: g.varName, at: Number(g.at) || Date.now() });
        }
      }
      this.save();
      this.publish();
      return { added, skipped };
    });
  }
}

// ---------- HTTP-маршруты /api/keys (вынесены сюда, чтобы проверки прошли по ним без сервера) ----------

export interface KeysApiDeps {
  vault: Vault;
  projects: () => Project[];
  /** Куда пишется резервная копия: в ядре — «Загрузки», в проверках — временная папка. */
  exportDir: string;
}

function docProject(projects: Project[], id: unknown): Project {
  const p = projects.find((x) => x.id === id && x.kind === "documents" && x.path);
  if (!p) throw err("Проект не найден", 404);
  return p;
}

const s = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : undefined);

/** Ответ маршрута ключей; ошибки — с кодом и текстом без значений. null — такого маршрута нет. */
export async function keysApi(d: KeysApiDeps, method: string, p: string, b: Record<string, unknown>): Promise<unknown> {
  const v = d.vault;
  if (v.blocked) throw err(v.blocked, 409);
  if (p === "/api/keys" && method === "GET") return { state: v.state, lockReason: v.lockReason, keys: await v.list(true) };
  if (method !== "POST") return null;
  if (p === "/api/keys") return { key: await v.add({ name: b.name, service: b.service, label: b.label, value: b.value, expiresAt: b.expiresAt }) };
  if (p === "/api/keys/grants") {
    const project = docProject(d.projects(), b.projectId);
    const keyId = s(b.keyId, 60) ?? "";
    if (b.preview === true) return { plan: v.plan(keyId, project, s(b.file, 80), s(b.varName, 100)) };
    return await v.grant(keyId, project, { file: s(b.file, 80), varName: s(b.varName, 100), replaceForeign: b.replaceForeign === true });
  }
  if (p === "/api/keys/grants/revoke") return { results: await v.revoke(s(b.keyId, 60) ?? "", String(b.projectId ?? ""), s(b.file, 80)) };
  if (p === "/api/keys/export") return { path: await v.exportTo(b.password, d.exportDir) };
  if (p === "/api/keys/import") return await v.importFrom(b.blob, b.password, (id) => d.projects().find((x) => x.id === id && x.kind === "documents" && x.path)?.path ?? null);
  if (p === "/api/keys/reopen") {
    if (v.state === "locked") await v.open();
    return { state: v.state, lockReason: v.lockReason };
  }
  const m = p.match(/^\/api\/keys\/([\w-]{1,40})\/(value|delete|meta)$/);
  if (m && m[2] === "value") return { results: await v.replace(m[1]!, b.value, b.updateGrants === true, b.expiresAt) };
  if (m && m[2] === "meta") return await v.setMeta(m[1]!, { name: b.name, service: b.service, label: b.label, expiresAt: b.expiresAt });
  if (m && m[2] === "delete") return await v.remove(m[1]!);
  return null;
}
