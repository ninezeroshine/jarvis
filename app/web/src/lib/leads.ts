// Ведущие в панели: Джарвис и помощники. Список и состояние приходят снимком ядра (leads); здесь — выбор вкладки,
// «прочитано» и действия по адресам /api/leads*. Правил ядра (кто что может) здесь нет: отказ ядра показывается как есть.
import { useSyncExternalStore } from "react";
import type { LeadView, ProjectSummary, RunView } from "./types.ts";
import { act, post, setUi, statusLabel } from "./control.ts";
import { SENIOR, leadHref, leadName } from "./derive.ts";
import { ago, plural } from "./format.ts";
import { PHONE } from "./phone.ts";
import { go } from "./router.ts";
import { passTo } from "./attachments.ts";
import { announce, dropLead, leadOpen, upsertLead, useStore } from "./store.ts";
import { ACCESS, type Access } from "../../../core/access.ts";
import type { TurnSettings } from "../../../core/engines/modes.ts";

export { SENIOR };

const NONE: LeadView[] = [];

/** Все ведущие из снимка: Джарвис первым. Ссылка стабильна — селектор useStore не зацикливается. */
export function useLeads(): LeadView[] {
  return useStore((s) => s.snap?.leads) ?? NONE;
}

export function useLead(id: string): LeadView | null {
  return useStore((s) => s.snap?.leads?.find((l) => l.id === id) ?? null);
}

/** Текущий разговор ведущего. runId есть, а запуска ещё нет в снимке — null: экран покажет загрузку, а не пустой разговор. */
export function useLeadRun(id: string): RunView | null {
  return useStore((s) => {
    const runId = s.snap?.leads?.find((l) => l.id === id)?.runId;
    return runId ? (s.snap?.runs.find((r) => r.id === runId) ?? null) : null;
  });
}

/** Имя ведущего для подписей; закрытый — «закрытый помощник», а пока ядро не ответило — просто «Помощник». */
export function useLeadName(id: string): string {
  return leadName(id, useStore((s) => (s.snap ? (s.snap.leads ?? NONE) : null)));
}

// ---------- последняя открытая вкладка ----------
// Строка внизу, боковая панель и «Спросить…» из меню пишут ведущему, чья вкладка была открыта последней.

const ACTIVE_KEY = "jarvis.lead.active";
let active = readActive();
const activeSubs = new Set<() => void>();

function readActive(): string {
  try {
    return localStorage.getItem(ACTIVE_KEY) || SENIOR;
  } catch {
    return SENIOR;
  }
}

export function setActiveLead(id: string) {
  if (active === id) return;
  active = id;
  try {
    localStorage.setItem(ACTIVE_KEY, id);
  } catch {
    // хранилище выключено — вкладка запомнится до перезагрузки
  }
  activeSubs.forEach((f) => f());
}

/**
 * Последняя открытая вкладка; закрытого или неизвестного помощника заменяет Джарвис. До снимка ядра вкладка остаётся
 * как была (сверить не с чем), а отправку держит askLead — она сверяет адресата со снимком.
 */
export function useActiveLead(): string {
  const id = useSyncExternalStore(
    (f) => (activeSubs.add(f), () => activeSubs.delete(f)),
    () => active,
  );
  const known = useStore((s) => !s.snap || !!s.snap.leads?.some((l) => l.id === id));
  return known ? id : SENIOR;
}

// ---------- «закончил» и непрочитанное ----------
// Ядро о просмотре не знает: когда владелец последний раз открывал вкладку, помнит этот браузер.

const SEEN_KEY = "jarvis.lead.seen";
let seen: Record<string, number> = readSeen();
const seenSubs = new Set<() => void>();

function readSeen(): Record<string, number> {
  try {
    const v = JSON.parse(localStorage.getItem(SEEN_KEY) ?? "{}") as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

export function markSeen(id: string, at = Date.now()) {
  if ((seen[id] ?? 0) >= at) return;
  seen = { ...seen, [id]: at };
  try {
    localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
  } catch {
    // без хранилища пометка «закончил» живёт до перезагрузки
  }
  seenSubs.forEach((f) => f());
}

export function useSeen(): Record<string, number> {
  return useSyncExternalStore(
    (f) => (seenSubs.add(f), () => seenSubs.delete(f)),
    () => seen,
  );
}

/** Состояние вкладки для пометки: открытая вкладка непрочитанной не бывает. */
export type TabMark = "error" | "waiting" | "working" | "done" | "quiet";
export function tabMark(l: LeadView, seenAt: number | undefined, open: boolean): TabMark {
  if (l.state !== "idle") return l.state;
  return !open && l.turnEndedAt && l.turnEndedAt > (seenAt ?? 0) ? "done" : "quiet";
}
export const MARK_DOT: Record<TabMark, string> = { error: "dot-coral", waiting: "dot-amber", working: "dot-lime is-live", done: "dot-lime", quiet: "" };

/** Непрочитанные письма — словами: «2 непрочитанных письма». */
export const lettersText = (n: number) => `${n} ${plural(n, ["непрочитанное письмо", "непрочитанных письма", "непрочитанных писем"])}`;

/** Ведущему не на чем идти: программа его модели выключена, а годного резерва нет. */
export const leadStuck = (l: LeadView) => l.route?.model === null;

/** Состояние строкой под именем в списке: коротко, главное первым — длинный хвост режется многоточием. */
export function leadLine(l: LeadView, mark: TabMark, now: number): string {
  const w = l.workers.working + l.workers.queued;
  if (mark === "waiting") return l.waitingFor ? `ждёт тебя: ${l.waitingFor}` : "ждёт тебя";
  if (mark === "working") return w ? `работает · исполнителей ${w}` : "работает";
  if (mark === "error") return "остановился с ошибкой";
  if (leadStuck(l)) return "не на чем работать";
  if (mark === "done") return `ответил ${ago(l.turnEndedAt, now)}`;
  return l.turnEndedAt ? `тихо · ${ago(l.turnEndedAt, now)}` : "тихо";
}

/** Подсказка строки: то же полностью, без текста команды; уровень и письма — впереди. */
export function leadTip(l: LeadView, mark: TabMark): string {
  const level = l.access === "turbo" ? "Уровень «Турбо»: исполнители идут без карточек. " : l.access === "auto" ? "Уровень «Авто»: карточки только на опасное. " : "";
  return `${level}${l.unread ? `${lettersText(l.unread)} — прочтёт со своим ходом или по «Разобрать сейчас». ` : ""}${stateTip(l, mark)}`;
}
function stateTip(l: LeadView, mark: TabMark): string {
  const w = l.workers.working + l.workers.queued;
  if (mark === "waiting") return l.waitingFor ? `Ждёт тебя: ${l.waitingFor}` : "Ждёт твоего решения";
  if (mark === "working") return w ? `Работает · исполнителей: ${w}${l.workers.queued ? `, ждут старта ${l.workers.queued}` : ""}` : "Работает";
  if (mark === "error") return "Разговор остановился с ошибкой — открой его";
  if (leadStuck(l)) return `Не пойдёт: ${l.route!.why}`;
  if (mark === "done") return "Закончил ход — ответ ещё не прочитан";
  return l.senior ? "Джарвис — старший: общие настройки, обход и уборка памяти" : "Тихо";
}

/** Следующий по списку с такой пометкой после открытого, по кругу; null — такой только открытый или его нет. */
export function nextMarked(rows: readonly { l: Pick<LeadView, "id">; on: boolean; mark: TabMark }[], mark: TabMark): string | null {
  const at = rows.findIndex((r) => r.on);
  return [...rows.slice(at + 1), ...rows.slice(0, Math.max(0, at))].find((r) => r.mark === mark)?.l.id ?? null;
}

/**
 * Точка состояния в шапке разговора — из того же state ядра, что пометка вкладки: работают одни исполнители — точка
 * живая, как и вкладка. Снимка ещё нет — точка без цвета.
 */
export function leadDot(l: LeadView | null): string {
  if (!l) return "dot";
  const tone = l.state === "error" ? "dot-coral" : l.state === "waiting" ? "dot-amber" : "dot-lime";
  return `dot ${tone}${l.state === "working" ? " is-live" : ""}`;
}

/**
 * Подпись рядом с точкой — по тому же state, что точка: что именно ждёт, ядро говорит в waitingFor; свой ход разговора
 * подписан подробнее (что делает модель). idle — подпись свободного разговора на этом экране.
 */
export function leadStateText(l: LeadView | null, run: RunView | null, idle: string, loading: boolean): string {
  if (loading) return "загружаю разговор…";
  if (!l) return idle;
  if (l.state === "error") return "разговор остановился с ошибкой";
  if (l.state === "waiting") return l.waitingFor ? `ждёт тебя: ${l.waitingFor}` : "ждёт тебя";
  if (l.state === "working") return run?.status === "working" ? statusLabel(run) : "работают исполнители";
  return idle;
}

/**
 * Показать разговор ведущего там, где он есть на этой странице: на главной — его вкладка, на других страницах — боковая
 * панель с ним, а на телефоне, где панели нет, — тоже его вкладка. focus — курсор в поле ввода.
 */
export function showLead(id: string, onHome: boolean, focus = false) {
  setActiveLead(id);
  if (onHome || matchMedia(PHONE).matches) go(leadHref(id));
  else setUi({ drawer: true });
  if (focus) setUi({ focusDock: Date.now() });
}

/**
 * Ключ черновика поля ввода ведущего: на главной и в боковой панели поля разные. По ключу же в поле приходит текст или
 * файл с другого места панели (passTo). У Джарвиса ключи прежние, чтобы набранное до появления помощников не пропало.
 */
export const leadDraft = (id: string, onHome: boolean) =>
  onHome ? (id === SENIOR ? "jarvis-home" : `lead-home:${id}`) : id === SENIOR ? "jarvis-drawer" : `lead-drawer:${id}`;

// ---------- действия ----------

/** Как назвать ведущего в тексте отказа, когда ядро не ответило словами. */
const who = (id: string) => (id === SENIOR ? "Джарвис" : "Помощник");

/**
 * Реплика ведущему. Помощнику — только после сверки со снимком ядра: до снимка адресат не проверен (последняя вкладка из
 * localStorage могла закрыться), а сводить его к Джарвису нельзя — реплика ушла бы не тому и на другую модель.
 * turn — уровень и скорость только на ход, который начнёт эта реплика; sendId — номер отправки (lib/draft.ts).
 */
export const askLead = async (id: string, text: string, attachments: string[] = [], turn?: TurnSettings, sendId?: string) => {
  const open = id === SENIOR || leadOpen(id);
  if (open !== true) {
    announce({ tone: "coral", title: `${who(id)} не принял сообщение`, detail: open === null ? "Панель ещё не получила от ядра список помощников — отправь через пару секунд" : "Помощник закрыт или не найден" });
    return null;
  }
  return act(() => post<{ runId: string }>(`/api/leads/${encodeURIComponent(id)}/send`, { text, attachments, turn, sendId }), `${who(id)} не принял сообщение`);
};
/**
 * Спросить ведущего с другого места панели (Ctrl+K, нижняя строка, меню, страница проекта): его разговор открывается сразу.
 * Ядро реплику не приняло — текст ложится в поле этого разговора, а не пропадает вместе с закрывшимся полем.
 */
export async function askShown(id: string, text: string, onHome: boolean): Promise<void> {
  showLead(id, onHome);
  if ((await askLead(id, text)) === null) passTo(leadDraft(id, onHome || matchMedia(PHONE).matches), { text });
}
export const newLeadThread = (id: string) => act(() => post<{ runId: string }>(`/api/leads/${encodeURIComponent(id)}/new`, {}), "Не удалось начать разговор");
/** «Разобрать сейчас» у письма: клик владельца начинает ход получателя с этим письмом. */
export const readLetterNow = (id: string, letterId: string) =>
  act(() => post<{ runId: string }>(`/api/leads/${encodeURIComponent(id)}/letters/${encodeURIComponent(letterId)}`, {}), "Письмо не ушло на разбор");
export const handoffLead = (id: string) => act(() => post<{ started: boolean; runId: string }>(`/api/leads/${encodeURIComponent(id)}/handoff`, {}), "Не удалось обновить контекст");
/** «Остаться в старом» у чипа автопересменки: следующее сообщение пойдёт в прежний разговор. Ответ ядра — в снимок. */
export async function stayLead(id: string): Promise<void> {
  const r = await act(() => post<{ lead: LeadView }>(`/api/leads/${encodeURIComponent(id)}/stay`, {}), "Не получилось остаться в старом разговоре");
  if (r?.lead) upsertLead(r.lead);
}
/** «Вернуть прошлый разговор»: он снова текущий, следующий ход перечитает его целиком. */
export const restoreLeadRun = (id: string, from: string) =>
  act(() => post<{ runId: string }>(`/api/leads/${encodeURIComponent(id)}/restore`, { from }), "Прошлый разговор не вернулся");

/**
 * Модель, уровень мышления, проекты и приписка о зоне ведущего — сразу; разговор сохраняется, пока модель у той же
 * программы, другая начнёт его заново с выжимкой. Ответ ядра ложится в
 * снимок; отказ — тостом со словами ядра и null.
 */
export async function updateLead(id: string, patch: { name?: string; model?: string; effort?: string; projectIds?: string[]; about?: string; fallbacks?: string[] }): Promise<LeadView | null> {
  const r = await act(() => post<{ lead: LeadView }>(`/api/leads/${encodeURIComponent(id)}`, patch), "Настройка не сохранилась");
  if (r?.lead) upsertLead(r.lead);
  return r?.lead ?? null;
}

/**
 * Уровень допуска вкладки (core/access.ts) — отдельным запросом. Ядро сразу перепроверяет открытые карточки вкладки и
 * отвечает, сколько закрылось: владелец видит это строкой. Отказ — тостом со словами ядра.
 */
export async function setLeadAccess(id: string, access: Access): Promise<boolean> {
  const r = await act(() => post<{ lead: LeadView; closed: number }>(`/api/leads/${encodeURIComponent(id)}`, { access }), "Уровень допуска не сохранился");
  if (!r) return false;
  if (r.lead) upsertLead(r.lead);
  announce({
    tone: access === "turbo" ? "amber" : "plain",
    title: `${who(id)}: уровень «${ACCESS[access].label}»`,
    detail: `${ACCESS[access].tip}${r.closed ? ` Закрыто открытых карточек: ${r.closed}.` : ""}`,
  });
  return true;
}

/** Открытые карточки разрешений у запусков вкладки (свои запуски ядра — обход, принятые предложения — не в счёт). */
export function openCardsOf(id: string, runs: readonly RunView[]): number {
  return runs.filter((r) => (r.lead ?? SENIOR) === id && !r.own).reduce((n, r) => n + (r.pending ?? 0), 0);
}

export interface NewLead {
  name: string;
  model: string;
  effort: string;
  /** Пусто — свободный помощник. */
  projectIds: string[];
  about?: string;
}

/** Проекты помощника, которые ещё есть в списке, по порядку выбора: исчезнувший проект пропускается. */
export function leadProjects(l: Pick<LeadView, "projectIds"> | null, projects: readonly ProjectSummary[]): ProjectSummary[] {
  return (l?.projectIds ?? []).flatMap((id) => projects.filter((p) => p.id === id).slice(0, 1));
}

/** Подпись выбора проектов: «Свободный» / «A» / «A, B» / «A, B и ещё 2». */
export function leadProjectsText(names: readonly string[]): string {
  if (!names.length) return "Свободный";
  if (names.length <= 2) return names.join(", ");
  return `${names.slice(0, 2).join(", ")} и ещё ${names.length - 2}`;
}

/** Заводит помощника. Отказ — исключением со словами ядра: окно показывает его у нужного поля. */
export async function createLead(body: NewLead): Promise<LeadView> {
  const r = await post<{ lead: LeadView }>("/api/leads", body);
  upsertLead(r.lead);
  return r.lead;
}

/** Закрывает помощника. Ядро просит подтверждения (confirm) — исключение с этим признаком и последствием в тексте. */
export async function closeLead(id: string, force = false): Promise<void> {
  await post<{ ok: true }>(`/api/leads/${encodeURIComponent(id)}/close`, force ? { force: true } : {});
  dropLead(id);
}

/** К какому полю окна создания относится отказ ядра. Тексты — из договора ядра и панели. */
export function errorField(msg: string): "name" | "model" | "effort" | "project" | "form" {
  if (/^Имя помощника|^Помощник с именем/.test(msg)) return "name";
  if (/^Уровень мышления/.test(msg)) return "effort";
  if (/модел/i.test(msg)) return "model";
  if (/^Проект/.test(msg)) return "project";
  return "form";
}
