// Разбор «От тебя»: отметки владельца, сохранённые пункты и их отправка своим ведущим, отмена закрытий. Файл задач и
// ведущих разбор получает через узкий ReviewHost; о запусках, моделях и настройках он не знает.
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ReviewOutcome } from "./contract.ts";
import type { TurnSettings } from "./engines/modes.ts";
import { fail } from "./errors.ts";
import type { Lead } from "./lead.ts";
import type { Leads } from "./leads.ts";
import { refuseLost } from "./paths.ts";
import { maskVault } from "./redact.ts";
import { addressee, checkReview, entryBucket, plainTitle, reviewMessage, savedFor, savedLead, tidySaved, withSaved, type SavedEntry, type SavedReview, type Verdict } from "./review.ts";
import type { Run } from "./runner.ts";
import { checkAnswers, type SurveyQuestion } from "./survey.ts";
import * as tasks from "./tasks.ts";

/** Что разбор берёт у ядра управления. */
export interface ReviewHost {
  leads: Pick<Leads, "list" | "open" | "byId">;
  /** TASKS.md в папке памяти; null — память ядру не названа. */
  tasksFile(): string | null;
  /** Список задач изменился: снимок уходит панели. */
  emitTasks(list: ReturnType<typeof tasks.list>): void;
  sendLead(id: string, text: string, files?: string[], shown?: string, turn?: TurnSettings): Run;
}

export class ReviewDesk {
  /**
   * Отмена закрытий разбора «От тебя»: последние пять, только в памяти. told — каким ведущим разбор написал, что эти
   * пункты закрыты: id ведущего → названия его закрытых пунктов.
   */
  private reviewUndo = new Map<string, { closed: tasks.Closed[]; told: Record<string, string[]>; ask: Record<string, SurveyQuestion[]>; authors: Record<string, string> }>();
  private readonly h: ReviewHost;

  constructor(host: ReviewHost) {
    this.h = host;
  }

  /** Файл задач для разбора: память ядру не названа или её папки нет на месте — отказ до первого чтения. */
  private file(): string {
    const file = this.h.tasksFile();
    if (!file) throw fail("Папка памяти не задана", 503);
    refuseLost(path.dirname(file));
    return file;
  }

  /**
   * Разбор «От тебя» (POST /api/tasks/review). Отметка без слов решается кодом: «Сделано» и «Уже не актуально» ядро
   * закрывает само одной записью файла, «Не сделано» оставляет пункт. Всё со словами уходит Джарвису одним обычным
   * сообщением владельца, текст собирает код. Нечего отдать Джарвису — модель не зовётся. Пункт ищется по тексту
   * целиком и только в «Жду»: изменённый за время разбора — не найден и не тронут. Закрытия можно отменить (undoReview),
   * пока ядро живо: отмена хранится в памяти, последние пять разборов. Сохранённый раньше разбор едет в эту же отправку.
   */
  reviewTasks(body: unknown): ReviewOutcome {
    return this.review(body, "now");
  }

  /**
   * «Сохранить» в разборе (POST /api/tasks/review/save): то же, что отправка, но пункты со словами не начинают ход, а
   * ложатся в TASKS-saved.json и уходят со следующим сообщением владельца своему ведущему (ownerSend). Пункты без слов
   * ядро закрывает сразу. Повторное сохранение сливается с прежним по тексту пункта.
   */
  saveReview(body: unknown): ReviewOutcome {
    return this.review(body, "save");
  }

  /**
   * Вернуть сохранённые пункты владельцу (POST /api/tasks/review/saved/drop): «Поправить» у пункта и «Отменить
   * сохранение». texts нет — все. Возвращает снятые записи: панель кладёт их обратно в черновик.
   */
  dropSaved(body: unknown): { items: SavedEntry[] } {
    const file = this.file();
    const raw = (body as { texts?: unknown } | null)?.texts;
    if (raw !== undefined && (!Array.isArray(raw) || raw.some((t) => typeof t !== "string"))) throw fail("Пункты — не список строк", 400);
    const saved = tasks.readSaved(file);
    const pick = (t: string) => !raw || (raw as string[]).includes(t);
    const items = saved.items.filter((i) => pick(i.text));
    if (!items.length) return { items };
    tasks.writeSaved(file, tidySaved({ items: saved.items.filter((i) => !pick(i.text)), closed: saved.closed }, this.h.leads.list().map((l) => l.id)));
    this.h.emitTasks(tasks.list(file));
    return { items };
  }

  /**
   * Сообщение владельца ведущему из панели (POST /api/leads/<id>/send). Сохранённый разбор этого ведущего едет с ним
   * одним ходом: текст владельца, за чертой — обычный блок разбора. Сохранённое очищается только после того, как
   * сообщение принято: отказ (закрытый помощник, чужое вложение) его не трогает. Письма, ответы на опрос, кнопки
   * действий и утренний обход сюда не ходят — сохранённое подхватывает только сообщение самого владельца.
   */
  ownerSend(id: string, text: string, files: string[] = [], turn?: TurnSettings): Run {
    const file = this.h.tasksFile();
    const saved = file ? tasks.readSaved(file) : null;
    if (!file || !saved?.items.length) return this.h.sendLead(id, text, files, undefined, turn);
    const lead = this.h.leads.open(id);
    const open = this.h.leads.list().map((l) => l.id);
    const mine = savedFor(saved, lead.id, open);
    if (!mine.items.length) return this.h.sendLead(id, text, files, undefined, turn);
    const valid = new Set(tasks.uniqueOpen(tasks.list(file)).filter((t) => t.section === "Жду").map((t) => t.text));
    const stale = mine.items.filter((i) => !valid.has(i.text));
    mine.items = mine.items.filter((i) => valid.has(i.text));
    const { body, shown } = mine.items.length ? withSaved(text, mine) : { body: text, shown: undefined };
    const run = this.h.sendLead(lead.id, body, files, shown, turn);
    // Заметка — после принятого сообщения: отказ (негодное вложение) следа в разговоре не оставляет
    if (stale.length) run.note(`Не отправил сохранённые ответы на изменённые или повторяющиеся пункты (${stale.length}). Ответы остались в TASKS-saved.json. Проверь «От тебя».`, "amber");
    if (!mine.items.length) return run;
    tasks.writeSaved(file, { items: saved.items.filter((i) => !mine.items.includes(i)), closed: saved.closed.filter((c) => !mine.closed.includes(c)) });
    // сохранённое ушло: у пунктов — след отправки до конца хода ведущего
    const at = Date.now();
    tasks.markSent(file, mine.items.map((i) => ({ text: i.text, lead: lead.id, at })), [], open);
    this.h.emitTasks(tasks.list(file));
    return run;
  }

  private review(body: unknown, mode: "now" | "save"): ReviewOutcome {
    const file = this.file();
    // Сохранённое раньше: «Отправить сейчас» уходит и с пустым черновиком, если есть что отправить из сохранённого
    const prev = tasks.readSaved(file);
    const entries = checkReview(body, mode === "now" && prev.items.length > 0);
    const md = fs.readFileSync(file, "utf8");
    const author = new Map(tasks.uniqueOpen(tasks.parse(md)).filter((t) => t.section === "Жду").map((t) => [t.text, t.author ?? null]));
    const open = new Set(author.keys());
    // Адресат каждого пункта — до любой записи: автор-помощник, если он открыт, иначе Джарвис (addressee)
    const leadsNow = this.h.leads.list();
    const to = (text: string) => addressee(author.get(text), leadsNow);
    const missing = entries.filter((e) => !open.has(e.text)).map((e) => e.text);
    // Ответы на варианты сверяются с вариантами пункта из файла ядра до любой записи: неизвестный вопрос или вариант,
    // ответ пункту без вариантов — 400, файл не тронут.
    const ask = tasks.readAsk(file);
    const found = entries
      .filter((e) => open.has(e.text))
      .map((e) => {
        if (!e.answers) return e;
        const qs = ask[e.text];
        if (!qs) throw fail(`У пункта «${plainTitle(e.text).slice(0, 80)}» нет вариантов ответа: обнови страницу`, 400);
        const answers = checkAnswers(qs, e.answers, false);
        return { text: e.text, ...(e.verdict ? { verdict: e.verdict } : {}), ...(e.note ? { note: e.note } : {}), ...(answers.length ? { answers } : {}), ask: qs };
      });
    const toClose = found.filter((e) => entryBucket(e) === "close").map((e) => ({ text: e.text, verdict: e.verdict as "done" | "drop" }));
    const toJarvis = found.filter((e) => entryBucket(e) === "jarvis");
    const kept = found.length - toClose.length - toJarvis.length;
    const done = toClose.length ? tasks.closeMany(md, toClose) : { md, closed: [] as tasks.Closed[] };
    if (done.closed.length) tasks.writeChanged(file, md, done.md);
    // варианты закрытых пунктов уходят из файла вариантов, но держатся для отмены
    const askGone = done.closed.length ? tasks.pruneAsk(file) : {};
    const closed = done.closed.map((c) => ({ title: c.title, verdict: c.verdict }));
    // Каждому ведущему — его пункты со словами и закрытые ядром его пункты; без пунктов со словами ему ничего не уходит.
    // before — закрытые прежним сохранением: о них ведущий узнаёт в этой же отправке.
    const byLead = new Map<string, { lead: Lead; say: (typeof toJarvis)[number][]; closed: tasks.Closed[]; before: { title: string; verdict: Verdict }[] }>();
    const slot = (lead: Lead) => byLead.get(lead.id) ?? byLead.set(lead.id, { lead, say: [], closed: [], before: [] }).get(lead.id)!;
    const openIds = leadsNow.map((l) => l.id);
    const leadAt = (id: string) => leadsNow.find((l) => l.id === savedLead(id, openIds))!;
    // Пункт, который пришёл и в этой отправке, берётся из неё — о нём не уходят две версии
    const sentTexts = new Set(entries.map((e) => e.text));
    const stale = prev.items.filter((i) => !open.has(i.text));
    const prevItems = prev.items.filter((i) => !sentTexts.has(i.text) && open.has(i.text));
    for (const i of stale) if (!missing.includes(i.text)) missing.push(i.text);
    let saved: SavedReview | null = null;
    if (mode === "save") {
      // файл лежит в agent/: значения хранилища в словах владельца закрыты до записи
      const masked = toJarvis.map((e) => ({
        ...e,
        lead: to(e.text).id,
        ...(e.note ? { note: maskVault(e.note) } : {}),
        ...(e.answers ? { answers: e.answers.map((a) => (a.own ? { ...a, own: maskVault(a.own) } : a)) } : {}),
      }));
      saved = tidySaved({ items: [...stale, ...prevItems, ...masked], closed: [...prev.closed, ...done.closed.map((c) => ({ key: tasks.closedKey(c), title: c.title, verdict: c.verdict, lead: to(c.text).id }))] }, openIds);
      tasks.writeSaved(file, saved);
      // для отмены: закрытия этого сохранения, о которых ведущий узнает со следующим сообщением
      for (const c of done.closed) if (saved.closed.some((s) => s.key === tasks.closedKey(c) && s.lead === to(c.text).id)) slot(to(c.text)).closed.push(c);
    } else {
      for (const i of prevItems) slot(leadAt(i.lead)).say.push(i);
      for (const c of prev.closed) slot(leadAt(c.lead)).before.push({ title: c.title, verdict: c.verdict });
      for (const e of toJarvis) slot(to(e.text)).say.push(e);
      for (const c of done.closed) slot(to(c.text)).closed.push(c);
    }
    // порядок — как у вкладок: Джарвис первым, дальше помощники по времени создания
    const told = leadsNow.map((l) => byLead.get(l.id)).filter((x): x is NonNullable<typeof x> => !!x && (mode === "save" ? x.closed.length > 0 : x.say.length > 0));
    let id: string | null = null;
    if (done.closed.length) {
      id = randomUUID();
      this.reviewUndo.set(id, { closed: done.closed, told: Object.fromEntries(told.map((x) => [x.lead.id, x.closed.map(tasks.closedKey)])), ask: askGone, authors: Object.fromEntries(done.closed.flatMap((c) => (to(c.text).senior ? [] : [[c.text, to(c.text).id]]))) });
      for (const k of [...this.reviewUndo.keys()].slice(0, -5)) this.reviewUndo.delete(k);
    }
    // Пункт, разобранный заново (сохранён, оставлен, отправлен ещё раз), теряет прежний след отправки
    tasks.markSent(file, [], found.map((e) => e.text), openIds);
    const base = { id, closed, kept, missing: missing.map(plainTitle) };
    if (saved) {
      this.h.emitTasks(tasks.list(file));
      // сохранено по ведущим (вместе с прежним сохранением), Джарвис первым
      const per = leadsNow.map((l) => ({ id: l.id, name: l.name, count: saved.items.filter((i) => savedLead(i.lead, openIds) === l.id).length })).filter((x) => x.count > 0);
      return { ...base, sent: 0, saved: per };
    }
    try {
      // Сохранённое раньше убирается по мере приёма, как в ownerSend: не принял ведущий — слова владельца остаются в файле
      let rest = prev;
      const hadSaved = prev.items.length > 0 || prev.closed.length > 0;
      for (const { lead, say, closed: own, before } of told) {
        const mine = [...before, ...own.map((c) => ({ title: c.title, verdict: c.verdict }))];
        const shown = `Разбор «От тебя» · ${lead.senior ? "Джарвису пунктов" : `${lead.name}: пунктов`}: ${say.length}${mine.length ? ` · закрыто ядром: ${mine.length}` : ""}`;
        this.h.sendLead(lead.id, reviewMessage(say, mine), [], shown);
        // след отправки — только после того, как ведущий сообщение принял: панель покажет «ушло, ждёт разбора»
        const at = Date.now();
        tasks.markSent(file, say.map((s) => ({ text: s.text, lead: lead.id, at })), [], openIds);
        const gone = new Set(say.map((s) => s.text));
        rest = { items: rest.items.filter((i) => !gone.has(i.text)), closed: rest.closed.filter((x) => savedLead(x.lead, openIds) !== lead.id) };
        if (hadSaved) tasks.writeSaved(file, rest);
      }
      if (hadSaved) tasks.writeSaved(file, { items: stale, closed: [] });
    } finally {
      this.h.emitTasks(tasks.list(file));
    }
    const helpers = told.filter((x) => !x.lead.senior);
    return {
      ...base,
      sent: told.reduce((n, x) => n + x.say.length, 0),
      // кому что ушло — только когда ушло помощнику: ответ одного Джарвиса прежний
      ...(helpers.length ? { to: told.map((x) => ({ id: x.lead.id, name: x.lead.name, count: x.say.length })) } : {}),
    };
  }

  /** Отмена закрытий разбора одним действием. Джарвису, которому разбор назвал эти пункты закрытыми, — строка со следующим сообщением. */
  undoReview(id: string): { restored: string[]; missing: string[] } {
    const file = this.file();
    const rec = this.reviewUndo.get(id);
    if (!rec) throw fail("Отменять нечего: разбор уже отменён или ядро перезапускалось", 409);
    // Помощника переименовали после разбора: его пункт возвращается с нынешним именем, иначе ушёл бы Джарвису
    const closed = rec.closed.map((c) => {
      const now = rec.authors[c.text] ? this.h.leads.byId(rec.authors[c.text]!) : undefined;
      if (!now || now.closed || tasks.authorOf(c.text) === now.name) return c;
      const text = tasks.withAuthor(c.text, now.name);
      if (rec.ask[c.text]) (rec.ask[text] = rec.ask[c.text]!), delete rec.ask[c.text];
      return { ...c, text, raw: tasks.withAuthor(c.raw, now.name) };
    });
    let out = { restored: [] as string[], missing: [] as string[] };
    const restored = new Set<string>();
    tasks.edit(file, (md) => {
      const r = tasks.restoreIn(md, closed);
      for (const key of r.restoredKeys) restored.add(key);
      out = { restored: r.restored, missing: r.missing };
      return r.md;
    });
    this.reviewUndo.delete(id);
    // вернувшимся пунктам — их варианты ответа: ключ — та же строка, что встала на место
    for (const c of closed) if (rec.ask[c.text] && restored.has(tasks.closedKey(c))) tasks.setAsk(file, c.text, rec.ask[c.text]!);
    this.h.emitTasks(tasks.list(file));
    // Строку об отмене получает тот ведущий, кому разбор назвал эти пункты закрытыми, — и только о его пунктах.
    // Закрытие из сохранённого разбора, который ещё не ушёл, просто убирается из него: ведущий о нём не знал.
    const saved = tasks.readSaved(file);
    const held = (leadId: string, key: string) => saved.closed.some((c) => c.lead === leadId && c.key === key);
    let unsaved = false;
    for (const [leadId, keys] of Object.entries(rec.told)) {
      const all = keys.filter((key) => restored.has(key));
      const back = closed.filter((c) => all.includes(tasks.closedKey(c)) && !held(leadId, tasks.closedKey(c))).map((c) => c.title);
      if (back.length < all.length) (saved.closed = saved.closed.filter((c) => !(c.lead === leadId && c.key && all.includes(c.key)))), (unsaved = true);
      const cur = this.h.leads.byId(leadId)?.current();
      if (back.length && cur) cur.carry.push(`Владелец отменил закрытия своего разбора «От тебя»: снова открыты в «Жду» — ${back.map((t) => `«${plainTitle(t)}»`).join("; ")}.`);
    }
    if (unsaved) tasks.writeSaved(file, saved);
    return out;
  }
}
