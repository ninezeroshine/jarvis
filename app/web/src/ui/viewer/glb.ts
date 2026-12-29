// Проверка GLB до загрузчика: он верит числам из описания и берёт память по ним. Здесь складывается всё, что он возьмёт, и всё,
// что придётся нарисовать.
import { ROOM, TOO_BIG, sceneCount } from "./limits.ts";

interface Accessor { bufferView?: number; count: number; componentType: number; type: string; sparse?: object }
interface Primitive { attributes: Record<string, number>; indices?: number; targets?: object[] }
interface Node { mesh?: number; children?: number[]; extensions?: { EXT_mesh_gpu_instancing?: { attributes: Record<string, number> } } }
interface Gltf {
  accessors?: Accessor[];
  bufferViews?: { byteLength?: number }[];
  meshes?: { primitives: Primitive[] }[];
  nodes?: Node[];
  scenes?: { nodes?: number[] }[];
}
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const NUMBERS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const sum = (list: number[]) => list.reduce((a, b) => a + b, 0);

/** Описание модели: в GLB это кусок JSON (последний, как у загрузчика), а бывает, что .glb назвали и обычный glTF. */
function describe(file: ArrayBuffer): Gltf {
  const view = new DataView(file), text = (at: number, size?: number) => new TextDecoder().decode(new Uint8Array(file, at, size));
  if (view.getUint32(0, true) !== 0x46546c67) return JSON.parse(text(0)) as Gltf;
  let json = "";
  for (let at = 12, end = view.getUint32(8, true); at < end; at += 8 + view.getUint32(at, true)) if (view.getUint32(at + 4, true) === 0x4e4f534a) json = text(at + 8, view.getUint32(at, true));
  return JSON.parse(json) as Gltf;
}

/** Бросает, если модель не поместится или узлы ходят по кругу: такую загрузчик ждал бы вечно. */
export function checkGlb(file: ArrayBuffer): void {
  const { accessors = [], bufferViews = [], meshes = [], nodes = [], scenes = [] } = describe(file);
  // Кусок файла копируется под каждое своё описание, а числа без куска — это нули во всю названную длину
  const copies = sum(bufferViews.map((v) => Math.min(v.byteLength ?? 0, file.byteLength)));
  const zeros = sum(accessors.map((a) => (a.bufferView === undefined || a.sparse ? a.count * (BYTES[a.componentType] ?? 0) * (NUMBERS[a.type] ?? 0) : 0)));
  if (copies + zeros > ROOM + file.byteLength) throw new Error(TOO_BIG);

  const count = (i?: number) => (i === undefined ? 0 : accessors[i]!.count);
  const weights = meshes.map(({ primitives }) => ({
    parts: primitives.length,
    // Изменённые формы (morph targets) three раскладывает в картинку на каждую вершину
    faces: sum(primitives.map((p) => (count(p.indices ?? p.attributes.POSITION) + count(p.attributes.POSITION) * (p.targets?.length ?? 0)) / 3)),
  }));
  const add = sceneCount(), path = new Set<number>();
  const visit = (i: number) => {
    const node = nodes[i]!;
    if (path.has(i)) throw new Error("Node cycle");
    path.add(i);
    const copy = Object.values(node.extensions?.EXT_mesh_gpu_instancing?.attributes ?? {})[0];
    const own = node.mesh === undefined ? { parts: 1, faces: 0 } : weights[node.mesh]!;
    add({ parts: own.parts, faces: own.faces * (copy === undefined ? 1 : count(copy)) });
    node.children?.forEach(visit);
    path.delete(i);
  };
  for (const s of scenes) s.nodes?.forEach(visit);
  if (!scenes.length) weights.forEach(add);
}
