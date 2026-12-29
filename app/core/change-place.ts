// Куда разбору изменений можно смотреть и писать: обычный файл внутри папки запуска или рабочей копии того же репозитория,
// по пути без ссылок. Спрашивается перед каждым чтением и каждой записью: пока журнал лежал, папку могли подменить ссылкой.
import fs from "node:fs";
import path from "node:path";
import { repoRoots } from "./owned.ts";
import { insideDir, placeKey } from "./paths.ts";
import { isSecretPath, isVaultPath } from "./policy.ts";

const norm = (p: string) => (process.platform === "win32" ? p.toLowerCase() : p);

/** Папки, где запуск правит файлы: своя и рабочие копии того же репозитория (исполнитель часто пишет в соседнюю). */
export const rootsOf = (cwd: string): string[] => [...new Set([path.resolve(cwd), ...repoRoots(cwd)])];

export interface PlaceProblem {
  why: string;
  /** Содержимое не показывается вовсе. */
  secret?: true;
}

export const HIDDEN = "Изменён, содержимое скрыто: в таких файлах лежат ключи или данные Jarvis. Отсюда он не возвращается.";
const LINK = "Путь идёт через ссылку: запись ушла бы в другое место.";

/**
 * Почему этот файл ядро не читает и не пишет; null — можно. was — настоящий путь файла на момент снимка (корень проекта и имя
 * внутри него): сам корень тоже могли подменить ссылкой на другую папку.
 */
export function placeProblem(file: string, roots: readonly string[], was?: string): PlaceProblem | null {
  const abs = path.resolve(file);
  const key = placeKey(abs);
  if ([abs, key].some((p) => isSecretPath(p) || isVaultPath(p))) return { why: HIDDEN, secret: true };
  if (was !== undefined && was !== key) return { why: "Путь теперь ведёт в другое место: папку заменили ссылкой." };
  // Папку запуска могли открыть через ссылку, а файл назвать настоящим путём — и наоборот
  const root = roots.find((d) => insideDir(abs, d)) ?? roots.find((d) => key === norm(abs) && insideDir(key, placeKey(d)));
  if (!root) return { why: "Файл лежит вне папки этой работы: туда панель не пишет." };
  const lexical = insideDir(abs, root);
  const rel = lexical ? path.relative(root, abs) : path.relative(placeKey(root), key);
  const parts = rel.split(path.sep);
  if (!rel || (process.platform === "win32" && rel.includes(":"))) return { why: "Это не обычный файл." };
  if (parts.some((p) => p.toLowerCase() === ".git") || key.split(path.sep).slice(placeKey(root).split(path.sep).length).includes(".git")) return { why: "Служебные файлы git панель не меняет." };
  if (!lexical) return null;
  // Ссылка могла и сломаться: настоящего пути у неё нет, поэтому каждое звено смотрится само
  for (let i = 1; i <= parts.length; i++) {
    const st = fs.lstatSync(path.join(root, ...parts.slice(0, i)), { throwIfNoEntry: false });
    if (!st) break;
    if (st.isSymbolicLink()) return { why: LINK };
    if (i === parts.length && st.isFile() && st.nlink > 1) return { why: LINK };
  }
  return key === path.join(placeKey(root), norm(rel)) ? null : { why: LINK };
}
