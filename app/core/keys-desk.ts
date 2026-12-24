// Ключи глазами ведущего: какой ключ, какому проекту и куда ядро его запишет, разрешения владельца с карточек и список без
// значений. Значение ключа сюда не приходит: пишет его хранилище (core/vault.ts).
import { fail } from "./errors.ts";
import type { Project } from "./projects.ts";
import { localDate } from "./schedule.ts";
import { expiryText, type GrantPlan, type Vault } from "./vault.ts";

/** Что ключам нужно от ядра управления. */
export interface KeysHost {
  /** Нет — хранилище к ядру не подключено. */
  vault?: Vault;
  findProject(q: string): Project | undefined;
}

export class KeysDesk {
  /**
   * Одноразовые разрешения на выдачу и отзыв ключа: кладёт клик владельца по карточке, забирает обработчик
   * инструмента. Без разрешения обработчик отказывает, даже если вызов как-то миновал карточку.
   */
  keyTickets = new Map<string, { replaceForeign: boolean }>();
  private readonly h: KeysHost;

  constructor(host: KeysHost) {
    this.h = host;
  }

  keyProject(ref: unknown): Project {
    const p = this.h.findProject(String(ref ?? ""));
    if (!p || p.kind !== "documents") throw fail(`Проект «${String(ref ?? "")}» не найден в папках проектов.`, 400);
    return p;
  }

  keyPlan(input: Record<string, unknown>): GrantPlan {
    if (!this.h.vault) throw fail("Хранилище ключей недоступно.", 503);
    const opt = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    return this.h.vault.plan(String(input.key ?? ""), this.keyProject(input.project), opt(input.file), opt(input.var));
  }

  keyRevokeTarget(input: Record<string, unknown>) {
    if (!this.h.vault) throw fail("Хранилище ключей недоступно.", 503);
    const key = this.h.vault.findKey(String(input.key ?? ""));
    const project = this.keyProject(input.project);
    return { key, project, grants: this.h.vault.grantsOf(key.id, project.id) };
  }

  /** Список ключей для модели: имена, сервисы, метки, срок и выдачи. Без значений и без последних символов. Срок меняет только владелец. */
  async keysText(): Promise<string> {
    const v = this.h.vault;
    if (!v) return "Хранилище ключей недоступно.";
    if (v.state === "locked") return `${v.lockReason} Ключи владелец восстановит на странице #/keys.`;
    const list = await v.list(false);
    if (!list.length) return "В хранилище пока нет ключей. Добавляет их только владелец на странице #/keys.";
    const st: Record<string, string> = {
      ok: "на месте", old: "старое значение", changed: "изменён вручную", missing: "строка пропала", "no-file": "файла нет",
      exposed: "файл больше не закрыт от git", unreadable: "файл не в UTF-8", unknown: "неизвестно",
    };
    return list
      .map((k) => {
        const where = k.grants.length ? k.grants.map((g) => `${g.project} (${g.file}, ${g.varName}, ${st[g.status]})`).join("; ") : "никому не выдан";
        return `- ${k.id} · ${k.name}${k.service ? ` · ${k.service}` : ""}${k.label ? ` · ${k.label}` : ""} · добавлен ${localDate(new Date(k.createdAt))} · срок: ${expiryText(k.expiresAt)} · выдан: ${where}`;
      })
      .join("\n");
  }
}

/** Текст карточки выдачи. Без значения и без «имя: значение» — иначе его съест redact. */
export function grantDetail(p: GrantPlan): string {
  const lines = [`Запишу переменную ${p.varName} в ${p.file} в папке ${p.dir}`];
  if (p.existing === "foreign") lines.push(`Заменю существующую переменную ${p.varName} — она записана не Jarvis.`);
  if (p.existing === "jarvis") lines.push(`Заменю переменную ${p.varName} — сейчас там ключ ${p.replacesKey ?? "из Jarvis"}.`);
  if (p.existing === "old") lines.push(`Сейчас там прежнее значение этого ключа — заменю его новым.`);
  if (p.existing === "same") lines.push("Это значение уже на месте — только запишу выдачу в учёт.");
  lines.push("Значение ключа пишет ядро, модель его не видит.");
  return lines.join("\n");
}
