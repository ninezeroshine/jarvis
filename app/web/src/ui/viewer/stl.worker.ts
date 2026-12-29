// Чтец STL: треугольники подряд, по три вершины. Нормали и цвета граней не нужны — модель рисуется гранёной и своим цветом.
// Загрузчик из three берёт память по числу из заголовка и вешается на недописанном тексте, поэтому чтец свой.
import { answer } from "./worker.ts";

/** Заголовок и число треугольников; один треугольник: нормаль, три вершины, два байта сверху. */
const HEAD = 84, FACE = 50;

function binary(file: ArrayBuffer): Float32Array {
  const view = new DataView(file), faces = view.getUint32(80, true);
  if (HEAD + faces * FACE > file.byteLength) throw new Error("Файл повреждён: в нём меньше данных, чем названо в начале.");
  const points = new Float32Array(faces * 9);
  for (let f = 0; f < faces; f++) for (let i = 0; i < 9; i++) points[f * 9 + i] = view.getFloat32(HEAD + f * FACE + 12 + i * 4, true);
  return points;
}

function text(file: ArrayBuffer): Float32Array {
  const points: number[] = [];
  for (const [, x, y, z] of new TextDecoder().decode(file).matchAll(/vertex\s+(\S+)\s+(\S+)\s+(\S+)/g)) points.push(+x!, +y!, +z!);
  return Float32Array.from(points.slice(0, points.length - (points.length % 9)));
}

answer(async (file: ArrayBuffer) => {
  // Двоичный — если длина сходится с числом треугольников: со слова solid начинается и он
  const fits = file.byteLength >= HEAD && file.byteLength === HEAD + new DataView(file).getUint32(80, true) * FACE;
  const written = !fits && /^.{0,4}solid/s.test(new TextDecoder("latin1").decode(file.slice(0, 16)));
  if (!written && file.byteLength < HEAD) throw new Error("Файл повреждён: в нём нет даже заголовка модели.");
  const points = written ? text(file) : binary(file);
  return { ok: points, move: [points.buffer] };
});
