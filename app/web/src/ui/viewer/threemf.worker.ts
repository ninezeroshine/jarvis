// Чтец 3MF: сетки, расстановка деталей и цвета. Загрузчик из three держит разметку модели деревом и на пластине мастерской
// занимает секунды и полгигабайта; здесь она читается подряд, прямо в массивы.
// ponytail: цвет у детали один — раскраска по треугольникам (paint_color, наборы цветов по граням) не читается; понадобится — брать
// её в readMesh, рядом с номерами вершин.
import { sceneCount } from "./limits.ts";
import { answer, said } from "./worker.ts";
import { unzip } from "./zip.ts";

export interface Part {
  /** Номер сетки в meshes: одна деталь на пластине стоит и десять раз. */
  mesh: number;
  /** Место по столбцам, как у Matrix4. */
  at: number[];
  color?: string;
}
export interface Plate {
  meshes: { points: Float32Array; faces: Uint32Array }[];
  parts: Part[];
  /** Сколько пластин в проекте слайсера: они разложены рядом, и общий размер — это размер раскладки. */
  plates?: number;
  /** Снимок пластины, который положил в файл слайсер. */
  picture?: Uint8Array;
  /** Почему модели нет. */
  why?: string;
}
export interface Question {
  file: ArrayBuffer;
  /** Только снимок: на модель памяти не хватило. */
  picture?: boolean;
}

/** Детали внутри деталей: файл, который ссылается сам на себя, иначе шёл бы без конца. */
const DEPTH = 12;
const UNIT: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };
const PICTURES = ["Metadata/plate_1.png", "Metadata/thumbnail.png", "Metadata/top_1.png"];

const attr = (tag: string, name: string) => new RegExp(`(?:^|[\\s:])${name}\\s*=\\s*"([^"]*)"`).exec(tag)?.[1];
/** Куски <tag …>…</tag> подряд: открывающий тег и содержимое. */
function* blocks(xml: string, tag: string): Generator<[head: string, body: string]> {
  const open = new RegExp(`<${tag}(\\s[^>]*)?>`, "g"), close = `</${tag}>`;
  for (let m; (m = open.exec(xml)); ) {
    if (m[0].endsWith("/>")) {
      yield [m[0], ""];
      continue;
    }
    const end = xml.indexOf(close, open.lastIndex);
    yield [m[0], xml.slice(open.lastIndex, end < 0 ? undefined : end)];
    if (end < 0) return;
    open.lastIndex = end + close.length;
  }
}

type Matrix = number[];
const SAME: Matrix = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
/** Двенадцать чисел 3MF: три столбца поворота и сдвиг. */
function matrix(text?: string): Matrix {
  const n = text?.trim().split(/\s+/).map(Number);
  if (n?.length !== 12 || !n.every(Number.isFinite)) return SAME;
  return [n[0]!, n[1]!, n[2]!, 0, n[3]!, n[4]!, n[5]!, 0, n[6]!, n[7]!, n[8]!, 0, n[9]!, n[10]!, n[11]!, 1];
}
const times = (a: Matrix, b: Matrix): Matrix =>
  Array.from({ length: 16 }, (_, i) => {
    const row = i % 4, col = i - row;
    return a[row]! * b[col]! + a[row + 4]! * b[col + 1]! + a[row + 8]! * b[col + 2]! + a[row + 12]! * b[col + 3]!;
  });

/** Числа атрибутов подряд: у вершины их три, у треугольника — номера трёх вершин. */
function readMesh(body: string): { points: Float32Array; faces: Uint32Array } | null {
  const cut = (tag: string) => body.slice(body.indexOf(`<${tag}`), body.indexOf(`</${tag}>`));
  const points: number[] = [], faces: number[] = [];
  let n = 0;
  for (const [, axis, value] of cut("vertices").matchAll(/\s([xyz])="([^"]*)"/g)) points[Math.floor(n++ / 3) * 3 + "xyz".indexOf(axis!)] = +value!;
  n = 0;
  for (const [, corner, value] of cut("triangles").matchAll(/\sv([123])="(\d+)"/g)) faces[Math.floor(n++ / 3) * 3 + +corner! - 1] = +value!;
  if (!points.length || !faces.length || points.length % 3 || faces.length % 3) return null;
  const last = points.length / 3;
  if (faces.some((v) => v >= last) || !points.every(Number.isFinite)) return null;
  return { points: Float32Array.from(points), faces: Uint32Array.from(faces) };
}

interface Thing {
  mesh?: number;
  color?: string;
  inner: { path: string; id: string; at: Matrix }[];
}

function read(file: Uint8Array): Plate {
  const files = unzip(file, (name) => /\.(model|rels)$|^Metadata\/(model|project)_settings\.config$/i.test(name));
  const text = (path: string) => {
    const raw = files[path];
    // Прочитанное сразу отпускается: рядом с массивами сетки оно заняло бы память вдвое
    delete files[path];
    return raw ? new TextDecoder().decode(raw) : "";
  };

  // Слайсер Bambu и Orca хранит цвет не в модели: у детали — номер катушки, цвета катушек — в настройках проекта
  const spools: string[] = [];
  try {
    spools.push(...((JSON.parse(text("Metadata/project_settings.config") || "{}") as { filament_colour?: string[] }).filament_colour ?? []));
  } catch {
    // настройки другого слайсера: модель останется серой
  }
  const spool = (body: string) => /key="extruder"\s+value="(\d+)"/.exec(body)?.[1];
  const colors = new Map<string, string | undefined>();
  const hidden = new Set<string>();
  const project = text("Metadata/model_settings.config");
  for (const [head, body] of blocks(project, "object")) {
    const id = attr(head, "id")!, own = spool(body.split("<part")[0]!);
    colors.set(id, spools[+(own ?? 1) - 1]);
    for (const [part, inside] of blocks(body, "part")) {
      const key = `${id}/${attr(part, "id")}`;
      colors.set(key, spools[+(spool(inside) ?? own ?? 1) - 1]);
      // Вырезы, опоры и усилители — области для слайсера, а не тело модели
      if (/subtype="(?!normal_part)/.test(part)) hidden.add(key);
    }
  }

  const root = (/<Relationship\s[^>]*3dmodel"[^>]*>/.exec(text("_rels/.rels"))?.[0].match(/Target="\/?([^"]+)"/)?.[1] ?? "3D/3dmodel.model");
  const meshes: Plate["meshes"] = [];
  const books = new Map<string, Map<string, Thing>>();
  let build = "", unit = 1;
  const open = (path: string): Map<string, Thing> => {
    const known = books.get(path);
    if (known) return known;
    const things = new Map<string, Thing>();
    books.set(path, things);
    const xml = text(path);
    if (path === root) {
      unit = UNIT[attr(/<model\s[^>]*>/.exec(xml)?.[0] ?? "", "unit") ?? "millimeter"] ?? 1;
      build = xml.slice(xml.lastIndexOf("<build"));
    }
    const paints = new Map<string, string[]>();
    for (const [head, body] of blocks(xml.slice(0, 1e6), "basematerials")) paints.set(attr(head, "id")!, [...body.matchAll(/displaycolor="([^"]+)"/g)].map((m) => m[1]!));
    for (const [head, body] of blocks(xml, "object")) {
      const thing: Thing = { inner: [], color: paints.get(attr(head, "pid") ?? "")?.[+(attr(head, "pindex") ?? 0)] };
      const mesh = body.includes("<mesh") && readMesh(body);
      if (mesh) thing.mesh = meshes.push(mesh) - 1;
      for (const [tag] of blocks(body.includes("<components") ? body.slice(body.indexOf("<components")) : "", "component"))
        thing.inner.push({ path: attr(tag, "path")?.replace(/^\//, "") ?? path, id: attr(tag, "objectid")!, at: matrix(attr(tag, "transform")) });
      things.set(attr(head, "id")!, thing);
    }
    return things;
  };

  const parts: Part[] = [], add = sceneCount();
  const place = (path: string, id: string, at: Matrix, color: string | undefined, depth: number, top: string) => {
    const thing = open(path).get(id);
    if (!thing || depth > DEPTH) return;
    // Считается каждый заход: по десять деталей на каждом уровне — это триллион уже на двенадцатом
    add({ parts: 1, faces: thing.mesh === undefined ? 0 : meshes[thing.mesh]!.faces.length / 3 });
    const paint = thing.color ?? color;
    if (thing.mesh !== undefined) parts.push({ mesh: thing.mesh, at, color: paint?.slice(0, 7) });
    for (const c of thing.inner) if (!hidden.has(`${top}/${c.id}`)) place(c.path, c.id, times(at, c.at), colors.get(`${top}/${c.id}`) ?? paint, depth + 1, top);
  };
  open(root);
  for (const [tag] of blocks(build, "item")) {
    const id = attr(tag, "objectid")!;
    place(attr(tag, "path")?.replace(/^\//, "") ?? root, id, matrix(attr(tag, "transform")), colors.get(id), 0, id);
  }
  if (unit !== 1) for (const p of parts) p.at = times([unit, 0, 0, 0, 0, unit, 0, 0, 0, 0, unit, 0, 0, 0, 0, 1], p.at);
  return { meshes, parts, plates: [...blocks(project, "plate")].filter(([, body]) => body.includes("<model_instance")).length };
}

answer(async ({ file, picture: only }: Question) => {
  const zip = new Uint8Array(file);
  const shots = unzip(zip, (name, size) => PICTURES.includes(name) && size < 30e6);
  const picture = PICTURES.map((p) => shots[p]).find(Boolean);
  let ok: Plate = { meshes: [], parts: [], picture };
  if (!only)
    try {
      ok = { ...read(zip), picture };
      if (!ok.parts.length) ok.why = "В этом файле только задание для принтера, самой модели в нём нет.";
    } catch (e) {
      ok.why = said(e);
    }
  return { ok, move: [...ok.meshes.flatMap((m) => [m.points.buffer, m.faces.buffer]), ...(picture ? [picture.buffer] : [])] };
});
