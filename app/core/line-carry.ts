// Строчная арифметика разбора изменений: чем «после» отличается от «до» и как перенести такое отличие на файл, который с
// тех пор правил кто-то ещё. Чистые функции без диска. Переносится только то, чьё место в нынешнем файле однозначно:
// строки, которые меняет перенос, стоят на месте нетронутыми. Иначе null — вызывающий отказывает словами, а не угадывает.
import { diff as listDiff } from "node:util";
import type { HunkLine } from "./changes-types.ts";

/** Строка файла: перевод строки хранится отдельно, поэтому CRLF, LF и конец файла без перевода переживают перенос. */
interface Line {
  text: string;
  eol: string;
}
/** from[a, b) заменяется на to[c, d). */
export interface Edit {
  a: number;
  b: number;
  c: number;
  d: number;
}

/** Строк в сравниваемой середине: дальше построчное сравнение заметно держит ядро, и середина считается одной правкой. */
const LINES_MAX = 6000;
const CONTEXT = 3;

export function split(s: string): Line[] {
  const out: Line[] = [];
  let at = 0;
  while (at < s.length) {
    const nl = s.indexOf("\n", at);
    if (nl < 0) {
      out.push({ text: s.slice(at), eol: "" });
      break;
    }
    const crlf = nl > at && s[nl - 1] === "\r";
    out.push({ text: s.slice(at, crlf ? nl - 1 : nl), eol: crlf ? "\r\n" : "\n" });
    at = nl + 1;
  }
  return out;
}

const join = (lines: readonly Line[]) => lines.map((l) => l.text + l.eol).join("");
/** Строка для сравнения: вид перевода не важен, а его отсутствие в конце файла — отличие. */
const key = (l: Line) => (l.eol ? `${l.text}\n` : l.text);

/** Какими переводами написан файл; ни одного — null. */
export function eolOf(lines: readonly Line[]): "\r\n" | "\n" | null {
  let crlf = 0;
  let lf = 0;
  for (const l of lines) if (l.eol === "\r\n") crlf++;
  else if (l.eol) lf++;
  return crlf + lf === 0 ? null : crlf > lf ? "\r\n" : "\n";
}

/** Различия двух списков строк по порядку. */
export function edits(from: readonly string[], to: readonly string[]): Edit[] {
  let head = 0;
  while (head < from.length && head < to.length && from[head] === to[head]) head++;
  let tail = 0;
  while (tail < from.length - head && tail < to.length - head && from[from.length - 1 - tail] === to[to.length - 1 - tail]) tail++;
  const left = from.slice(head, from.length - tail);
  const right = to.slice(head, to.length - tail);
  if (!left.length && !right.length) return [];
  if (!left.length || !right.length || left.length + right.length > LINES_MAX) return [{ a: head, b: head + left.length, c: head, d: head + right.length }];
  const out: Edit[] = [];
  let a = head;
  let c = head;
  let cur: Edit | null = null;
  // util.diff помечает единицей то, что есть только в первом списке: первым идёт «стало» (как в core/drafts.ts)
  for (const [op] of listDiff(right, left) as [number, string][]) {
    if (op === 0) {
      cur = null;
      a++;
      c++;
      continue;
    }
    if (!cur) out.push((cur = { a, b: a, c, d: c }));
    if (op === 1) cur.d = ++c;
    else cur.b = ++a;
  }
  return out;
}

/** Собрать файл после замен: середина без перевода строки склеила бы соседей, поэтому получает перевод файла. */
function build(base: readonly Line[], parts: readonly { at: number; drop: number; put: readonly Line[] }[], eol: string): string {
  const out = [...base];
  for (const p of [...parts].sort((x, y) => y.at - x.at)) out.splice(p.at, p.drop, ...p.put);
  return join(out.map((l, i) => (l.eol || i === out.length - 1 ? l : { ...l, eol })));
}

/** Строки «put» в переводах файла, куда они ложатся: совпали переводы — как были (и у файла со смешанными). */
const dressed = (put: readonly Line[], own: string | null, eol: string) => (own === null || own === eol ? put : put.map((l) => (l.eol ? { ...l, eol } : l)));

function count(list: readonly string[], block: readonly string[]): number {
  let n = 0;
  for (let i = 0; i + block.length <= list.length; i++) if (block.every((x, k) => list[i + k] === x)) n++;
  return n;
}

/** Где в нынешнем файле стоят строки from[i]; нет — строка изменена или удалена. */
function places(from: readonly string[], now: readonly string[]): (number | undefined)[] {
  const pos = new Array<number | undefined>(from.length);
  let a = 0;
  let c = 0;
  for (const e of [...edits(from, now), { a: from.length, b: from.length, c: now.length, d: now.length }]) {
    while (a < e.a) pos[a++] = c++;
    a = e.b;
    c = e.d;
  }
  return pos;
}

interface Match {
  pos: readonly (number | undefined)[];
  /** Опора: строка одна и в прежнем, и в нынешнем файле и стоит на своём месте. */
  sure: readonly boolean[];
}

function match(from: readonly string[], now: readonly string[]): Match {
  const pos = places(from, now);
  const tally = (list: readonly string[]) => list.reduce((m, l) => m.set(l, (m.get(l) ?? 0) + 1), new Map<string, number>());
  const [a, b] = [tally(from), tally(now)];
  return { pos, sure: from.map((l, i) => pos[i] !== undefined && a.get(l) === 1 && b.get(l) === 1) };
}

/**
 * Место правки e в нынешнем файле или null. Меняемые строки должны стоять подряд и нетронутыми; вставка на место
 * удалённого опирается на соседей, и между ними не должно появиться нового. Похожих мест быть не должно: сопоставление
 * строк охотно уводит правку на такой же блок рядом.
 */
function locate(e: Edit, m: Match, from: readonly string[], now: readonly string[]): number | null {
  const { pos } = m;
  const left = e.a === 0 ? -1 : pos[e.a - 1];
  const right = e.b === from.length ? now.length : pos[e.b];
  let at = pos[e.a];
  if (e.a === e.b) {
    if (left !== undefined && right !== undefined && right !== left + 1) return null;
    at = right ?? (left === undefined ? undefined : left + 1);
  }
  if (at === undefined) return null;
  for (let i = e.a; i < e.b; i++) if (pos[i] !== at + i - e.a) return null;
  return alone(e, m, from, now) ? at : null;
}

/**
 * Одно ли такое место. Смотрится участок между ближайшими опорами (или краями файла). Он нетронут — порядок строк говорит
 * сам за себя. Тронут — блок должен встречаться в нём один раз и до, и после, а его строки и соседи не должны прибавиться:
 * прибавились — рядом сделали копию, и какая из них прежняя, уже не узнать.
 */
function alone(e: Edit, { pos, sure }: Match, from: readonly string[], now: readonly string[]): boolean {
  let l = e.a - 1;
  while (l >= 0 && !sure[l]) l--;
  let r = e.b;
  while (r < from.length && !sure[r]) r++;
  const was = from.slice(l + 1, r);
  const is = now.slice(l < 0 ? 0 : pos[l]! + 1, r === from.length ? now.length : pos[r]!);
  if (was.length === is.length && was.every((x, i) => x === is[i])) return true;
  const near = [e.a - 1, e.b].filter((i) => i > l && i < r && pos[i] !== undefined);
  const block = e.a < e.b ? from.slice(e.a, e.b) : near.map((i) => from[i]!);
  if (block.length && (count(was, block) !== 1 || count(is, block) !== 1)) return false;
  return [...new Set([...block, ...near.map((i) => from[i]!)])].every((x) => count(is, [x]) <= count(was, [x]));
}

/** Последнее сопоставление строк: фрагменты одного файла спрашивают его подряд. */
let aligned: ({ now: string; from: string } & Match) | null = null;

/** Перенести отличие «from → to» на now. null — место правки в now неоднозначно или его строки уже изменены. */
export function carry(now: string, from: string, to: string): string | null {
  if (now === from) return to;
  if (now === to) return now;
  const [n, f, t] = [split(now), split(from), split(to)];
  const list = edits(f.map(key), t.map(key));
  // Отличие только в переводах строк: по строкам его не перенести
  if (!list.length) return null;
  const [nowText, fromText] = [n.map((l) => l.text), f.map((l) => l.text)];
  if (aligned?.now !== now || aligned.from !== from) aligned = { now, from, ...match(fromText, nowText) };
  const eol = eolOf(n) ?? eolOf(f) ?? eolOf(t) ?? "\n";
  const parts: { at: number; drop: number; put: readonly Line[] }[] = [];
  for (const e of list) {
    const at = locate(e, aligned, fromText, nowText);
    if (at === null) return null;
    parts.push({ at, drop: e.b - e.a, put: dressed(t.slice(e.c, e.d), eolOf(t), eol) });
  }
  const out = build(n, parts, eol);
  // Перевод строки в конце файла с тех пор сняли или добавили — это тоже поздняя правка, она остаётся
  const [had, has] = [f.at(-1), n.at(-1)];
  if (!had || !has || !had.eol === !has.eol || !out) return out;
  if (has.eol) return out.endsWith("\n") ? out : out + eol;
  return out.replace(/([^\n])\r?\n$/, "$1");
}

export interface Hunk {
  edits: Edit[];
  oldStart: number;
  newStart: number;
  lines: HunkLine[];
}

/** Отличия «до» и «после» фрагментами, как в обычном диффе: правки ближе шести строк друг к другу — один фрагмент. */
export function hunks(before: string, after: string): Hunk[] {
  const [f, t] = [split(before), split(after)];
  const list = edits(f.map(key), t.map(key));
  const out: Hunk[] = [];
  for (let i = 0; i < list.length; ) {
    let j = i + 1;
    while (j < list.length && list[j]!.a - list[j - 1]!.b <= CONTEXT * 2) j++;
    const part = list.slice(i, j);
    const [first, last] = [part[0]!, part.at(-1)!];
    const lead = Math.min(CONTEXT, first.a);
    const lines: HunkLine[] = [];
    let a = first.a - lead;
    let c = first.c - lead;
    const same = (until: number) => {
      while (a < until) lines.push({ op: " ", text: t[c]!.text, old: ++a, now: ++c });
    };
    for (const e of part) {
      same(e.a);
      for (; a < e.b; a++) lines.push({ op: "-", text: f[a]!.text, old: a + 1, ...(f[a]!.eol ? {} : { bare: true as const }) });
      for (; c < e.d; c++) lines.push({ op: "+", text: t[c]!.text, now: c + 1, ...(t[c]!.eol ? {} : { bare: true as const }) });
    }
    same(Math.min(f.length, last.b + CONTEXT));
    out.push({ edits: part, oldStart: first.a - lead + 1, newStart: first.c - lead + 1, lines });
    i = j;
  }
  return out;
}

/** «После», в котором правки list возвращены к «до». */
export function without(before: string, after: string, list: readonly Edit[]): string {
  const [f, t] = [split(before), split(after)];
  const eol = eolOf(t) ?? eolOf(f) ?? "\n";
  return build(t, list.map((e) => ({ at: e.c, drop: e.d - e.c, put: dressed(f.slice(e.a, e.b), eolOf(f), eol) })), eol);
}

/** Номер каждой строки «после» в нынешнем файле; null — этой строки там уже нет. */
export function linesNow(after: string, now: string): (number | null)[] {
  const [t, n] = [split(after).map((l) => l.text), split(now).map((l) => l.text)];
  return places(t, n).map((p) => (p === undefined ? null : p + 1));
}

/** Доля общих строк: переименование с правкой узнаётся по ней. */
export function alike(a: string, b: string): number {
  if (a === b) return 1;
  const [x, y] = [split(a).map((l) => l.text), split(b).map((l) => l.text)];
  if (!x.length || !y.length) return 0;
  const changed = edits(x, y).reduce((n, e) => n + e.b - e.a, 0);
  return (x.length - changed) / Math.max(x.length, y.length);
}

/** Готовый unified diff (git, шаг ленты) — теми же фрагментами. Заголовок без чисел оставляет строки без номеров. */
export function parseUnified(text: string): { oldStart?: number; newStart?: number; lines: HunkLine[] }[] {
  const out: { oldStart?: number; newStart?: number; lines: HunkLine[] }[] = [];
  let old: number | undefined;
  let now: number | undefined;
  for (const raw of text.split("\n")) {
    const l = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (l.startsWith("@@")) {
      const m = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l);
      old = m ? Number(m[1]) : undefined;
      now = m ? Number(m[2]) : undefined;
      out.push({ ...(m ? { oldStart: old, newStart: now } : {}), lines: [] });
      continue;
    }
    const cur = out.at(-1);
    if (!cur) continue;
    const op = l[0];
    if (op === "\\") {
      const last = cur.lines.at(-1);
      if (last) last.bare = true;
    } else if (op === "+") cur.lines.push({ op, text: l.slice(1), ...(now !== undefined ? { now: now++ } : {}) });
    else if (op === "-") cur.lines.push({ op, text: l.slice(1), ...(old !== undefined ? { old: old++ } : {}) });
    else if (op === " ") cur.lines.push({ op, text: l.slice(1), ...(old !== undefined && now !== undefined ? { old: old++, now: now++ } : {}) });
  }
  return out;
}
