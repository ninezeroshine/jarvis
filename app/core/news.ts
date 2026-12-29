// О чём сказать владельцу, когда панели нет перед глазами: агент ждёт решения, работа закончена, что-то сломалось, вошло новое
// устройство. Решает ядро и один раз; показывают страница дома (web/src/lib/notify.ts) и телефон (core/push.ts). В тексте — что
// случилось и у какого проекта: ни задачи, ни вопроса, ни ответа. Правила — docs/boundaries/panel.md. Файл читает и панель.
import { leadHref, leadName, leadOf } from "./lead-names.ts";
import type { RunView } from "./run-types.ts";

/** Что устройство выбирает галочками. */
export const NEWS_KINDS = ["wait", "done", "broken"] as const;
export type NewsKind = (typeof NEWS_KINDS)[number];

export interface News {
  /** Свой у каждого события: повтор доставки по нему видно. */
  id: string;
  /** device — вход нового устройства: о нём говорят всем, галочки у него нет. */
  kind: NewsKind | "device";
  title: string;
  body?: string;
  /** Место панели: его откроет касание. Уведомление с тем же местом новое событие заменяет. */
  href: string;
}

const WORDS: Record<NewsKind, string> = { wait: "Ждёт решения", done: "Закончено", broken: "Сломалось" };

type Lead = { id: string; name: string };
type Told = Omit<News, "id">;

/**
 * Что случилось с одним запуском. Ждёт решения — появилась карточка или открылся лист опроса. Сломалось — упал, ход
 * оборвался, долгая работа встала; прерванное и остановленное по чьей-то воле (byHand) — нет. Ход, который кончился при
 * открытом листе, — ожидание ответов: о нём уже сказано.
 */
function turned(b: RunView, r: RunView): NewsKind | null {
  if (r.pending > b.pending || (r.survey && r.survey.id !== b.survey?.id)) return "wait";
  if (r.long) return !r.long.outcome || r.long.outcome === b.long?.outcome ? null : r.long.outcome === "paused" ? "broken" : "done";
  if (r.status === "error") return b.status === "error" ? null : "broken";
  if (r.byHand || r.survey || !["working", "waiting", "queued"].includes(b.status)) return null;
  if (r.status === "stopped" || (r.status === "idle" && r.cut)) return "broken";
  // Из очереди в покой — разговор, который открыли, но ничего ещё не спросили
  return b.status !== "queued" && r.status === "idle" ? "done" : null;
}

/**
 * Новости между двумя снимками запусков. Исполнители ведущего заканчивают пачкой: пока хоть один работает или ждёт старта,
 * о готовых молчим. Пачка у каждого ведущего своя: исполнители Джарвиса не держат молчащей пачку помощника.
 */
export function runNews(prev: readonly RunView[], next: readonly RunView[], projectName: (id: string | null) => string, leads: () => readonly Lead[] = () => []): Told[] {
  const before = new Map(prev.map((r) => [r.id, r]));
  const out: Told[] = [];
  const say = (kind: NewsKind, who: string, href: string) => void out.push({ kind, title: `${WORDS[kind]} · ${who}`, href });
  // Пачку держат работающие и ждущие старта исполнители ведущего, ожидание клика — нет
  const inBatch = (lead: string) => (r: RunView) => !r.long && r.kind === "worker" && !!r.parentRunId && leadOf(r) === lead && (r.status === "working" || r.status === "queued");
  const finished = new Map<string, string[]>();
  for (const r of next) {
    const b = before.get(r.id);
    if (!b) continue;
    const lead = leadOf(r), talk = r.kind === "jarvis";
    const kind = turned(b, r);
    if (!kind) continue;
    const who = talk ? leadName(lead, leads()) : projectName(r.projectId);
    if (kind === "done" && !talk && r.parentRunId && !r.long) finished.set(lead, [...(finished.get(lead) ?? []), who]);
    else say(kind, who, talk ? leadHref(lead) : `#/r/${r.id}`);
  }
  for (const [lead, names] of finished) if (!next.some(inBatch(lead))) say("done", [...new Set(names)].join(", "), leadHref(lead));
  return out;
}

export interface DeviceRow {
  id: string;
  name: string;
  kind: "passkey" | "password";
  /** Новое: владелец ещё не сказал «это я». */
  fresh: boolean;
  waits: boolean;
  /** Незнакомый браузер, вошедший ключом этого устройства: у каждого своё значение. */
  strange: string | null;
}

/** Новость о доступе издалека: одна на настройки панели и уведомление. */
export function deviceNews(d: Pick<DeviceRow, "name" | "kind" | "waits"> & { strange: string | boolean | null }): { title: string; body: string } {
  if (d.waits) return { title: `Новое устройство: ${d.name}`, body: "ждёт «Это я» и пока ничего не видит. Не твоё — отключи" };
  if (d.strange) return { title: `Новый браузер: ${d.name}`, body: "вошёл ключом этого устройства. Не ты — отключи" };
  return { title: `${d.kind === "password" ? "Вошли паролем" : "Новое устройство"}: ${d.name}`, body: "открывает Jarvis издалека. Не твоё — отключи" };
}

export interface NewsDeps {
  projectName: (id: string | null) => string;
  leads: () => readonly Lead[];
  tell: (n: News) => void;
}

/**
 * Следит за запусками и устройствами и говорит о каждом событии один раз. Первый снимок после старта ядра — точка отсчёта:
 * о том, что случилось до него, уже сказано или говорить поздно (запуск, оборванный перезапуском, предложит продолжить карточка).
 */
export class NewsDesk {
  private readonly d: NewsDeps;
  private runs: readonly RunView[] | null = null;
  /** Когда снят прошлый снимок. */
  private at = 0;
  private fresh: ReadonlySet<string> | null = null;

  constructor(d: NewsDeps) {
    this.d = d;
  }

  private tell(n: Told): void {
    this.d.tell({ id: crypto.randomUUID(), ...n });
  }

  onRuns(next: readonly RunView[]): void {
    const was = this.runs, { at } = this;
    // Состояние долгой работы ядро правит на месте: без копии прежнее менялось бы вместе с новым
    this.runs = next.map((r) => (r.long ? { ...r, long: { ...r.long } } : r));
    this.at = Date.now();
    if (!was) return;
    // Запуск мог упасть или спросить раньше первого своего снимка. Прошлый разговор, который подняли из истории, создан давно — не он
    const known = new Set(was.map((r) => r.id));
    const born = next.filter((r) => !known.has(r.id) && r.createdAt >= at).map((r): RunView => ({ ...r, status: "queued", pending: 0, survey: null }));
    for (const n of runNews([...was, ...born], next, this.d.projectName, this.d.leads)) this.tell(n);
  }

  /** Знакомое устройство становится новостью снова каждый раз, когда его ключом входят из ещё одного незнакомого браузера. */
  onDevices(rows: readonly DeviceRow[]): void {
    const key = (d: DeviceRow) => `${d.id} ${d.strange ?? ""}`;
    const was = this.fresh, fresh = rows.filter((d) => d.fresh);
    this.fresh = new Set(fresh.map(key));
    if (was) for (const d of fresh) if (!was.has(key(d))) this.tell({ kind: "device", ...deviceNews(d), href: "#/settings/remote" });
  }
}
