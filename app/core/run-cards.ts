// Карточки запуска: разрешение, вопрос и план ждут здесь ответа владельца, здесь же живут его разрешения «до конца запуска».
// Что делать с вызовом, решает политика (core/policy.ts); этот модуль исполняет вердикт. Процесс, статус и ленту держит Run
// (core/runner.ts): сюда он приходит узким интерфейсом CardsHost.
import { randomUUID } from "node:crypto";
import type { CanUseTool, PermissionResult } from "@anthropic-ai/claude-agent-sdk";
import { DEPLOY_RULE } from "./commands.ts";
import { fail } from "./errors.ts";
import type { From } from "./http.ts";
import { dropLinks } from "./owned.ts";
import { awayAllow, categoryOf, decide, deletionFuse, isSecretPath, isVaultPath, overDeny, PLAN_ACCEPTED, type Grant, type PolicyFacts } from "./policy.ts";
import { redact } from "./redact.ts";
import type { AskQuestion, Decision, Mode, RunItem, RunKind } from "./run-types.ts";
import { proposedDiff } from "./step-diff.ts";

/** Всё, что программа сказала о вызове вместе с просьбой о разрешении (canUseTool): сигнал отмены, причина, пометки. */
export type CallInfo = Parameters<CanUseTool>[2];

/** Что карточкам нужно от запуска. */
export interface CardsHost {
  readonly kind: RunKind;
  readonly cwd: string;
  mode(): Mode;
  /** Факты о запуске для политики: читаются на каждый вызов. */
  facts(): PolicyFacts;
  item(id: string): RunItem | undefined;
  /** Положить элемент в ленту или заменить его. */
  show(item: RunItem): void;
  note(text: string, tone?: Extract<RunItem, { k: "note" }>["tone"]): void;
  /** Режим вслед за решением владельца. */
  enterMode(mode: Mode): void;
  /** Захват папки проекта (core/claim.ts): null — свободна, иначе кем занята, словами. */
  claim(mode: Mode): string | null;
  /** Ответ владельца уточнил задачу: уточнение переживает замену программы. */
  requirement(text: string): void;
  /** Карточка легла в ленту: запуск ждёт владельца. */
  waiting(item: RunItem): void;
  /** Ждать больше нечего: запуск снова работает. false — он и не числился ждущим, снимок не ушёл. */
  resumed(): boolean;
  /** Разослать снимок запусков. */
  changed(): void;
}

interface Pending {
  /** Что за карточка и по какому правилу легла: ответ сверяется с ними, а не с тем, чем назвался сам. */
  kind: Decision["kind"];
  rule: string;
  /** Инструмент вызова: при переключении уровня допуска открытая карточка проводится через политику заново (recheck). Нет — вопрос или план. */
  name?: string;
  /** Id шага этого вызова в ленте. */
  step?: string;
  input: Record<string, unknown>;
  resolve: (r: PermissionResult) => void;
  /** Что клик «до конца запуска» по этой карточке разрешит: программы деплоя или сайт для загрузки файлов. Нет поля — такого клика у карточки нет. */
  grant?: Grant[];
  /** Проверка режима auto для вызова не сработала (autoModeUnchecked): карточку закрывает только клик. */
  unchecked?: true;
}

const grantKey = (g: Grant) => `${g.rule}\n${g.tool}`;
/** Разрешение словами — для заметок в ленте запуска. */
const grantText = (g: Grant) => {
  const cat = categoryOf(g.rule);
  return cat ? cat.what : `деплой через ${g.tool}`;
};

export class RunCards {
  private readonly pending = new Map<string, Pending>();
  /**
   * Утверждённый план, который ждёт свободной папки проекта (core/claim.ts): карточка остаётся в pending, процесс ждёт
   * ответа на ExitPlanMode, режим plan. Снимает его releasePlan — Control, когда папка освободилась, или «Запустить
   * всё равно». Только в памяти: после перезапуска ядра процесса нет, карточка истекает (expire в core/control.ts).
   */
  planHeld: { itemId: string; mode: Mode } | null = null;
  /**
   * Разрешения владельца «до конца запуска»: деплой через программу и загрузка файлов на сайт. Живут только в памяти
   * и только пока идёт ход: итог хода, остановка, падение процесса и перезапуск ядра их снимают. В журнал запуска и в restore не попадают.
   */
  private readonly allowed = new Map<string, Grant>();
  /** Карточки, которые закрыл уровень допуска при переключении (recheck), а не клик владельца. */
  private readonly byLevel = new Set<string>();
  /** Что предохранитель ссылок снял перед удалением: модель узнаёт это с ответом инструмента (takeUnlinked). */
  private unlinked: string | null = null;
  private readonly host: CardsHost;

  constructor(host: CardsHost) {
    this.host = host;
  }

  /** Сколько карточек ждёт ответа. */
  get size(): number {
    return this.pending.size;
  }

  /** Действующие разрешения владельца «до конца запуска». */
  get grants(): Grant[] {
    return [...this.allowed.values()];
  }

  /**
   * Краткое описание открытого запроса, на котором стоит сессия (если статус waiting). brief — только заголовок
   * карточки: в нём стоит причина, а текста команды, вопроса и плана нет. Так карточка названа в уведомлении вне вкладки.
   */
  summary(brief = false): string | null {
    for (const itemId of this.pending.keys()) {
      const it = this.host.item(itemId);
      if (!it) continue;
      if (it.k === "permission") return brief ? redact(it.title).replace(/\s+/g, " ").slice(0, 90) : `разрешение: ${it.title}${it.detail ? ` — ${it.detail.split("\n")[0]!.slice(0, 100)}` : ""}`;
      if (it.k === "plan" && it.held) return brief ? "утверждённый план ждёт свободной папки" : "утверждённый план ждёт, пока в папке проекта закончит исполнитель другого ведущего";
      if (it.k === "plan") return brief ? "план ждёт утверждения" : `утверждение плана (${it.plan.split("\n").length} строк)`;
      if (it.k === "ask") return brief ? "вопрос к тебе" : `вопрос: ${it.questions[0]?.question?.slice(0, 120) ?? "уточнение"}`;
    }
    return null;
  }

  /** Разрешения «до конца запуска» кончаются вместе с ходом: дальше запуск продолжает уже новое сообщение, и оно начинает с карточки. */
  dropGrants(why: string) {
    if (!this.allowed.size) return;
    const what = this.grants.map(grantText).join(", ");
    this.allowed.clear();
    this.host.note(`Разрешение на ${what} снято: ${why}`, "plain");
  }

  /** Владелец отозвал разрешение на странице запуска: следующая такая команда снова придёт карточкой. */
  revokeGrant(tool: string) {
    const mine = this.grants.filter((g) => g.tool === tool);
    if (!mine.length) throw fail("Этого разрешения уже нет", 400);
    for (const g of mine) this.allowed.delete(grantKey(g));
    this.host.note(`Разрешение на ${mine.map(grantText).join(", ")} отозвано`, "amber");
    this.host.changed();
  }

  /** «Разрешить» на этой карточке издалека — только с отпечатком: его спрашивает маршрут (core/routes/decisions.ts). */
  needsProof(itemId: string): boolean {
    const p = this.pending.get(itemId);
    return !!p?.rule && awayAllow(p.rule) === "proof";
  }

  /** Ответ владельца на карточку. from — с домашнего компьютера или издалека (core/remote/). */
  decide(itemId: string, d: Decision, from: From = "home"): void {
    const p = this.pending.get(itemId);
    if (!p) throw fail("Запрос уже закрыт", 400);
    // Раньше любых изменений: ответ на вопрос или план, присланный карточке разрешения, пропустил бы вызов мимо «Разрешить»
    if (d.kind !== p.kind) throw fail("Ответ не подходит к этой карточке: обнови страницу", 400);
    if (from === "away" && d.kind === "permission" && d.allow && awayAllow(p.rule) === "home")
      throw fail("Это разрешение касается ключей или самого Jarvis: его дают только с домашнего компьютера. Отклонить можно и отсюда.", 403);
    if (this.planHeld?.itemId === itemId) throw fail("План уже утверждён и ждёт свободной папки проекта", 400);
    // Уточнения задачи переживают замену программы. Разрешения на инструменты сюда не входят.
    if (this.host.kind === "worker" && d.kind === "ask" && this.find(itemId, "ask"))
      this.host.requirement(`Ответы владельца на вопросы исполнителя: ${JSON.stringify(d.answers)}`);
    if (this.host.kind === "worker" && d.kind === "plan" && this.find(itemId, "plan") && d.feedback?.trim())
      this.host.requirement(`Уточнение плана владельцем: ${d.feedback}`);
    // Утверждение плана — вход в запись: папку держит исполнитель другого ведущего — план утверждён, но ждёт (core/claim.ts)
    if (d.kind === "plan" && d.approve) {
      const mode = d.mode ?? "acceptEdits";
      const busy = this.host.claim(mode);
      if (busy) {
        this.planHeld = { itemId, mode };
        const it = this.find(itemId, "plan");
        if (it) this.host.show({ ...it, state: "approved", feedback: d.feedback, held: true });
        this.host.note(`План утверждён, но правки не начинаются: ${busy}. Агент продолжит сам, когда тот закончит или остановится; «Запустить всё равно» — не дожидаясь.`, "amber");
        this.host.changed();
        return;
      }
    }
    // До закрытия запроса: отказ в «до конца запуска» оставляет карточку открытой. Право на такой клик ядро записало само,
    // когда клало карточку, — у карточек ключей, автономности, нового сайта, удаления и git push его нет.
    if (d.kind === "permission" && d.forRun && !(d.allow && p.grant?.length)) throw fail("Эту карточку нельзя разрешить до конца запуска — только один раз", 400);
    this.pending.delete(itemId);
    if (d.kind === "permission") {
      const it = this.find(itemId, "permission");
      if (it) this.host.show({ ...it, state: d.allow ? "allowed" : "denied", answeredAt: Date.now(), ...(d.forRun && p.grant ? { forRun: true } : {}) });
      if (d.forRun && p.grant) {
        for (const g of p.grant) this.allowed.set(grantKey(g), g);
        const deploys = p.grant.filter((g) => g.rule === DEPLOY_RULE).map((g) => g.tool);
        const routine = p.grant.filter((g) => categoryOf(g.rule)).map(grantText);
        if (deploys.length) this.host.note(`Деплой через ${deploys.join(", ")} разрешён до конца этого запуска: такие команды пойдут без карточки, пока исполнитель не закончит ход. Отозвать можно на странице запуска.`, "amber");
        if (routine.length) this.host.note(`Разрешено до конца этого запуска: ${routine.join(", ")}. Такие действия пойдут без карточки, пока исполнитель не закончит ход; рядом с push, деплоем, удалением чужого или обращением к ядру карточка остаётся. Отозвать можно на странице запуска.`, "amber");
      }
      // «Разрешать правки до конца» переводит в acceptEdits; из auto не переводим — там это вернуло бы карточки на команды.
      // Из plan это ещё и вход в запись: папку держит исполнитель другого ведущего — режим не меняется (core/claim.ts)
      if (d.allow && d.always && this.host.kind === "worker" && this.host.mode() !== "auto") {
        const busy = this.host.mode() === "plan" ? this.host.claim("acceptEdits") : null;
        if (busy) this.host.note(`Правки до конца не включены: ${busy}. Режим плана остаётся.`, "amber");
        else this.host.enterMode("acceptEdits");
      }
      p.resolve(d.allow ? { behavior: "allow", updatedInput: p.input } : { behavior: "deny", message: "Владелец отклонил это действие. Не повторяй его без нового запроса." });
    } else if (d.kind === "ask") {
      const it = this.find(itemId, "ask");
      if (it) this.host.show({ ...it, state: "answered", answers: d.answers });
      p.resolve({ behavior: "allow", updatedInput: { ...p.input, answers: d.answers } });
    } else {
      const it = this.find(itemId, "plan");
      if (it) this.host.show({ ...it, state: d.approve ? "approved" : "revise", feedback: d.feedback });
      if (d.approve) {
        this.host.enterMode(d.mode ?? "acceptEdits");
        p.resolve({ behavior: "allow", updatedInput: p.input });
      } else p.resolve({ behavior: "deny", message: `Владелец просит доработать план: ${d.feedback ?? "без комментария"}` });
    }
    this.settled();
  }

  /**
   * Папка освободилась или владелец нажал «Запустить всё равно»: утверждённый план, который ждал (planHeld), получает
   * свой режим, и агент начинает правки. false — ждущего плана нет.
   */
  releasePlan(): boolean {
    const h = this.planHeld;
    this.planHeld = null;
    const p = h ? this.pending.get(h.itemId) : undefined;
    if (!h || !p) return false;
    this.pending.delete(h.itemId);
    const it = this.find(h.itemId, "plan");
    if (it) {
      const { held: _was, ...rest } = it;
      this.host.show(rest);
    }
    this.host.enterMode(h.mode);
    p.resolve({ behavior: "allow", updatedInput: p.input });
    this.settled();
    return true;
  }

  /** Отвечать больше некому: процесс кончился или запуск остановлен. Карточки закрываются как истёкшие. */
  expirePending(why: string) {
    this.planHeld = null;
    for (const [itemId, p] of this.pending) {
      const it = this.host.item(itemId);
      if (it && (it.k === "permission" || it.k === "ask" || it.k === "plan")) this.host.show({ ...it, state: "expired" } as RunItem);
      p.resolve({ behavior: "deny", message: why });
    }
    this.pending.clear();
  }

  /** Вызов инструмента, о котором программа спрашивает ядро: вердикт политики исполняется здесь — лента, карточка, ожидание клика. */
  async decideTool(name: string, input: Record<string, unknown>, call: CallInfo): Promise<PermissionResult> {
    const t = Date.now();
    const unchecked = call.autoModeUnchecked;
    const v = decide({ name, input, ...(unchecked ? { unchecked } : {}) }, this.host.facts());
    if (v.do === "answer") {
      // Предохранитель ссылок — до строки в ленте: не снялись — удаление не идёт
      const fuse = v.result.behavior === "allow" ? this.unlink(name, input) : null;
      if (fuse) return fuse;
      if (v.line) this.autoLine(t, name, call.toolUseID, v.line);
      return v.result;
    }
    if (v.do === "ask") return this.waitFor({ k: "ask", id: randomUUID(), t, questions: v.questions as AskQuestion[], state: "open" }, { input }, call.signal);
    if (v.do === "plan") {
      if (!v.accepted) return this.waitFor({ k: "plan", id: randomUUID(), t, plan: v.plan, state: "open" }, { input }, call.signal);
      this.host.show({ k: "plan", id: randomUUID(), t, plan: v.plan, state: "approved" });
      return { behavior: "deny", message: PLAN_ACCEPTED };
    }
    // Что с карточки можно разрешить до конца запуска: программы деплоя или сайт загрузки (у загрузки правило названо отдельно).
    const rule = v.grant?.[0]?.rule;
    const diff = proposedDiff(name, input, this.host.cwd, (abs) => isSecretPath(abs) || isVaultPath(abs));
    const away = awayAllow(v.rule);
    const item: Extract<RunItem, { k: "permission" }> = {
      k: "permission", id: randomUUID(), t, tool: name, title: v.title, detail: redact(v.detail), state: "open", rule: v.rule,
      ...(v.grant ? { runGrant: v.grant.map((g) => g.tool) } : {}),
      ...(rule && rule !== DEPLOY_RULE ? { runGrantRule: rule } : {}),
      ...(v.grantWhat ? { runGrantWhat: v.grantWhat } : {}),
      ...(v.hint ? { hint: v.hint } : {}),
      ...(away !== "open" ? { away } : {}),
      ...(diff ? { diff } : {}),
    };
    const res = await this.waitFor(item, { name, step: call.toolUseID, input, ...(v.grant ? { grant: v.grant } : {}), ...(unchecked ? { unchecked } : {}) }, call.signal);
    if (res.behavior === "allow") {
      const fuse = this.unlink(name, input);
      if (fuse) return fuse;
      // Пропущено уровнем после переключения, а не кликом: сайт в список не пишется, ключ не выдаётся
      if (!this.byLevel.delete(item.id)) v.onAllow?.();
    }
    return res;
  }

  /**
   * Уровень допуска вкладки сменился (Control.accessChanged): открытые карточки разрешений проводятся через политику
   * заново, и те, на которые теперь готов ответ (на Турбо — почти все), закрываются без клика. Вопросы, листы и планы
   * не трогаются. Предохранитель ссылок срабатывает так же, как после клика (decideTool ждёт этот ответ).
   * Смена уровня издалека не пропускает карточку, которую разрешают только дома или с отпечатком на неё саму.
   */
  recheck(from: From = "home"): number {
    let done = 0;
    for (const [itemId, p] of [...this.pending]) {
      if (!p.name) continue;
      const it = this.find(itemId, "permission");
      if (!it || it.state !== "open") continue;
      const v = decide({ name: p.name, input: p.input, ...(p.unchecked ? { unchecked: p.unchecked } : {}) }, this.host.facts());
      if (v.do !== "answer") continue;
      const ok = v.result.behavior === "allow";
      if (ok && from === "away" && awayAllow(p.rule) !== "open") continue;
      this.pending.delete(itemId);
      this.byLevel.add(itemId);
      this.host.show({ ...it, state: ok ? "allowed" : "denied", answeredAt: Date.now(), ...(v.line?.by ? { by: v.line.by } : {}) });
      if (v.line) this.autoLine(Date.now(), p.name, p.step, v.line);
      p.resolve(v.result);
      done++;
    }
    if (done) this.settled();
    return done;
  }

  /** Что предохранитель ссылок снял с прошлого раза, словами для модели; null — ничего. */
  takeUnlinked(): string | null {
    const was = this.unlinked;
    this.unlinked = null;
    return was;
  }

  private find<K extends RunItem["k"]>(id: string, k: K): Extract<RunItem, { k: K }> | undefined {
    const it = this.host.item(id);
    return it?.k === k ? (it as Extract<RunItem, { k: K }>) : undefined;
  }

  /** Карточка закрыта ответом: ждать больше нечего — запуск снова работает, иначе снимок уходит и так. */
  private settled() {
    if (this.pending.size || !this.host.resumed()) this.host.changed();
  }

  private waitFor(item: Extract<RunItem, { k: Decision["kind"] }>, ask: Omit<Pending, "resolve" | "kind" | "rule">, signal: AbortSignal): Promise<PermissionResult> {
    return new Promise<PermissionResult>((resolve) => {
      // Запрос регистрируется до оповещения: host.waiting читает summary и должен увидеть эту карточку.
      this.pending.set(item.id, { ...ask, kind: item.k, rule: item.k === "permission" ? (item.rule ?? "") : "", resolve });
      signal.addEventListener("abort", () => {
        if (!this.pending.has(item.id)) return;
        this.pending.delete(item.id);
        if (this.planHeld?.itemId === item.id) this.planHeld = null;
        const it = this.host.item(item.id);
        if (it) this.host.show({ ...it, state: "expired" } as RunItem);
        resolve({ behavior: "deny", message: "Запрос отменён" });
        if (!this.pending.size) this.host.resumed();
      });
      this.host.show(item);
      this.host.waiting(item);
    });
  }

  private autoLine(t: number, name: string, step: string | undefined, line: NonNullable<Extract<ReturnType<typeof decide>, { do: "answer" }>["line"]>) {
    this.host.show({
      k: "auto", id: randomUUID(), t, tool: name, command: redact(line.command).slice(0, 600), label: line.label,
      ...(step ? { step } : {}),
      ...(line.grant !== undefined ? { grant: line.grant } : {}),
      ...(line.by ? { by: line.by } : {}),
      ...(line.rule ? { rule: line.rule } : {}),
    });
  }

  /**
   * Предохранитель ссылок (решение владельца 12.12, на любом уровне допуска): перед рекурсивным удалением и `git worktree
   * remove`, которые ядро пропускает, снимаются ссылки — сама цель, если она ссылка (junction на живой профиль Chrome),
   * и ссылки внутри неё (node_modules основной копии). Папки, на которые они указывали, остаются целы. null — удаление
   * может идти; иначе отказ со словами: ссылки снять не удалось или обход больше предела.
   */
  private unlink(name: string, input: Record<string, unknown>): PermissionResult | null {
    if (this.host.kind !== "worker") return null;
    // Тот же предохранитель, что в политике (обход папок — из её кэша): отказ со словами или цели со ссылками
    const fuse = deletionFuse({ name, input });
    if (!fuse) return null;
    if ("deny" in fuse) return { behavior: "deny", message: fuse.deny };
    const dropped: string[] = [];
    const failed: string[] = [];
    for (const t of fuse.targets) {
      const r = dropLinks(t);
      if (r.over) return { behavior: "deny", message: overDeny(t) };
      dropped.push(...r.dropped);
      failed.push(...r.failed);
    }
    if (dropped.length) {
      const words = dropped.slice(0, 8).join(", ") + (dropped.length > 8 ? ` и ещё ${dropped.length - 8}` : "");
      this.host.note(`Сняты ссылки перед удалением: ${words}. Папки, на которые они указывали, не тронуты.`, "amber");
      this.unlinked = `Ядро Jarvis сняло ссылки на папки перед удалением (${words}): удалились сами ссылки, а не папки, на которые они указывали.`;
    }
    if (failed.length) return { behavior: "deny", message: `Ядро Jarvis: не удалось снять ссылки ${failed.slice(0, 5).join(", ")} — удаление сквозь них стёрло бы живые папки, поэтому оно не выполнено. Сними их сами (cmd //c rmdir <ссылка>, без /s) и повтори.` };
    return null;
  }
}
