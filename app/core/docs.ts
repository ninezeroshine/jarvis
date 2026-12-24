// Актуальность правил проекта: короткая памятка CLAUDE.md и справочники docs/boundaries/ сверяются с кодом
// чтением файлов и регулярными выражениями, без модели и сети. Вызывается из core/checks/docs.ts.
import fs from "node:fs";
import path from "node:path";

export const MEMO_MAX = 14 * 1024;
const BOOKS = "docs/boundaries";

export type DocProblems = { size: string[]; toc: string[]; paths: string[]; names: string[] };

// Пути `core/…` и `web/src/…`, названные в тексте: от app/.
const PATH_RE = /(?<![\w/.-])(?:core|web\/src)\/[\w./-]+/g;
// «`a`, `b` и `c` в `core/файл.ts`» — имена перед названным файлом или папкой.
const NAMED_RE = /((?:`[^`\n]+`(?:,\s*|\s+и\s+))*`[^`\n]+`)\s+в\s+`((?:core|web\/src)\/[^`\n]+)`/g;
const IDENT_RE = /[A-Za-z_$][\w$]*/g;

const trimPath = (p: string) => p.replace(/[.,]+$/, "");

function sources(full: string): string[] {
  const st = fs.statSync(full, { throwIfNoEntry: false });
  if (!st) return [];
  if (st.isFile()) return [full];
  return fs.readdirSync(full, { recursive: true, encoding: "utf8" })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => path.join(full, f));
}

export function docProblems(root: string): DocProblems {
  const app = path.join(root, "app");
  const out: DocProblems = { size: [], toc: [], paths: [], names: [] };
  const memoFile = path.join(root, "CLAUDE.md");
  const memo = fs.readFileSync(memoFile, "utf8");
  const size = Buffer.byteLength(memo);
  if (size > MEMO_MAX) out.size.push(`CLAUDE.md ${size} байт, потолок ${MEMO_MAX}`);

  const dir = path.join(root, BOOKS);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".md")).sort() : [];
  const linked = [...memo.matchAll(/\]\((docs\/boundaries\/[^)\s]+)\)/g)].map((m) => m[1] ?? "");
  for (const l of linked) if (!fs.existsSync(path.join(root, l))) out.toc.push(`оглавление ведёт на несуществующий ${l}`);
  for (const f of files) if (!linked.includes(`${BOOKS}/${f}`)) out.toc.push(`${BOOKS}/${f} нет в оглавлении CLAUDE.md`);
  if (!files.length) out.toc.push(`в ${BOOKS} нет справочников`);

  const cache = new Map<string, string>();
  const textOf = (rel: string) => {
    if (!cache.has(rel)) cache.set(rel, sources(path.join(app, rel)).map((f) => fs.readFileSync(f, "utf8")).join("\n"));
    return cache.get(rel)!;
  };
  const docs: [string, string][] = [["CLAUDE.md", memo], ...files.map((f): [string, string] => [`${BOOKS}/${f}`, fs.readFileSync(path.join(dir, f), "utf8")])];
  for (const [name, text] of docs) {
    for (const m of text.matchAll(PATH_RE)) {
      const rel = trimPath(m[0]);
      if (!fs.existsSync(path.join(app, rel))) out.paths.push(`${name}: нет app/${rel}`);
    }
    for (const [, list = "", where = ""] of text.matchAll(NAMED_RE)) {
      const rel = trimPath(where);
      const code = textOf(rel);
      if (!code) continue; // несуществующий путь уже назван выше
      for (const [, tick = ""] of list.matchAll(/`([^`]+)`/g)) {
        if (/^(?:core|web\/src)\//.test(tick)) continue; // соседний путь в списке, а не имя
        const idents = tick.match(IDENT_RE) ?? [];
        const missing = idents.filter((id) => !new RegExp(`(?<![\\w$])${id.replace(/\$/g, "\\$")}(?![\\w$])`).test(code));
        if (missing.length) out.names.push(`${name}: \`${tick}\` не найдено в ${rel} (${missing.join(", ")})`);
      }
    }
  }
  return out;
}
