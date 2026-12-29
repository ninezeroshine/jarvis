// Сцена 3D: модель на светлой подложке, вращение пальцем и мышью. Кадр рисуется, только когда что-то сдвинулось: открытая
// модель не греет телефон.
import {
  Box3, BufferAttribute, BufferGeometry, Color, DirectionalLight, Group, HemisphereLight, LoadingManager, Matrix4, Mesh, MeshStandardMaterial,
  PerspectiveCamera, Scene, Vector3, WebGLRenderer, type Material, type Object3D, type Texture,
} from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { checkGlb } from "./glb.ts";
import type { Plate } from "./threemf.worker.ts";

export interface Solid {
  body: Object3D;
  /** Ширина, глубина и высота, мм. */
  size: [number, number, number];
  plates?: number;
}
/** Цвет в файле не назван. */
const GREY = "#aeb4bf";
// Грани печатной детали видны и без нормалей в файле, а вывернутая стенка не пропадает
const plastic = (color: string = GREY) => new MeshStandardMaterial({ color: new Color(color), flatShading: true, roughness: 0.62, metalness: 0.04, side: 2 });

/** Детали и STL стоят на столе принтера: вверх смотрит Z, а у сцены — Y. */
function solid(body: Object3D, upZ: boolean): Solid {
  body.updateMatrixWorld(true);
  const box = new Box3().setFromObject(body, true), s = box.getSize(new Vector3());
  if (box.isEmpty() || !Number.isFinite(s.length()) || !s.length()) throw new Error("В файле нет ни одной поверхности.");
  const out = new Group().add(body);
  if (upZ) out.rotation.x = -Math.PI / 2;
  return { body: out, size: upZ ? [s.x, s.y, s.z] : [s.x, s.z, s.y] };
}

export function fromPlate({ meshes, parts, plates }: Plate): Solid {
  const shapes = meshes.map(({ points, faces }) => new BufferGeometry().setAttribute("position", new BufferAttribute(points, 3)).setIndex(new BufferAttribute(faces, 1)));
  const paints = new Map<string | undefined, Material>();
  const all = new Group();
  for (const p of parts) {
    const paint = paints.get(p.color) ?? plastic(p.color);
    paints.set(p.color, paint);
    const m = new Mesh(shapes[p.mesh], paint);
    m.applyMatrix4(new Matrix4().fromArray(p.at));
    all.add(m);
  }
  return { ...solid(all, true), plates };
}

/** Вершины треугольников подряд, по три числа. */
export const fromStl = (points: Float32Array): Solid => solid(new Mesh(new BufferGeometry().setAttribute("position", new BufferAttribute(points, 3)), plastic()), true);

const SQUEEZED = /DRACO|Meshopt|KTX2|Basis/i;
/** GLB меряет метрами и ставит модель на Y; сцены мастерской — миллиметрами и на Z, о чём пишут в extras. */
export async function fromGlb(file: ArrayBuffer): Promise<Solid> {
  checkGlb(file);
  // Чужой адрес внутри модели не запрашивается: картинки и данные — только из самого файла
  const inside = new LoadingManager().setURLModifier((url) => (/^(blob|data):/.test(url) ? url : "data:,"));
  const gltf = await new GLTFLoader(inside).parseAsync(file, "").catch((e: Error) => {
    throw new Error(SQUEEZED.test(e.message) ? "Модель сжата способом, который панель не разбирает." : "Файл повреждён, или его части лежат отдельно.");
  });
  // Сцены в файле может не быть вовсе: тогда все его сетки как есть
  const body = (gltf.scene as Object3D | undefined) ?? new Group().add(...((await gltf.parser.getDependencies("mesh")) as Object3D[]));
  const mm = (gltf.asset.extras as { units?: string } | undefined)?.units === "mm";
  const size = new Box3().setFromObject(body).getSize(new Vector3());
  // Двадцать метров в длину — это деталь, которую выгрузили в миллиметрах
  if (!mm && Math.max(size.x, size.y, size.z) < 20) body.scale.multiplyScalar(1000);
  return solid(body, mm);
}

function drop(body: Object3D): void {
  body.traverse((o) => {
    if (!(o instanceof Mesh)) return;
    (o.geometry as BufferGeometry).dispose();
    for (const m of [o.material].flat() as Material[]) {
      for (const v of Object.values(m)) if ((v as Texture | null)?.isTexture) (v as Texture).dispose();
      m.dispose();
    }
  });
}

export interface Stage {
  /** Повернуть на доли круга: вбок и вверх. */
  turn: (x: number, y: number) => void;
  closer: (yes: boolean) => void;
  reset: () => void;
  stop: () => void;
}

/** Поставить модель на холст. Бросает, если экран не умеет WebGL. */
export function stage(canvas: HTMLCanvasElement, { body }: Solid): Stage {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true });
  renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
  const scene = new Scene(), camera = new PerspectiveCamera(32, 1);
  const box = new Box3().setFromObject(body), half = box.getSize(new Vector3()).divideScalar(2), radius = half.length();
  body.position.sub(box.getCenter(new Vector3()));
  const corners = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => new Vector3(i & 1 ? half.x : -half.x, i & 2 ? half.y : -half.y, i & 4 ? half.z : -half.z));
  // Свет едет с камерой: тёмной стороны у модели нет, с какой бы ни смотрели. Вместе лампы дают не больше π — белая деталь не выгорает
  const lamp = new DirectionalLight(0xffffff, 2.15);
  lamp.position.set(-0.6, 0.9, 1);
  camera.add(lamp);
  scene.add(body, camera, new HemisphereLight(0xffffff, 0x8a8d96, 0.95));

  const controls = new OrbitControls(camera, canvas);
  controls.enableDamping = !matchMedia("(prefers-reduced-motion: reduce)").matches;
  controls.dampingFactor = 0.14;
  let raf = 0, touched = false;
  const draw = () => {
    raf ||= requestAnimationFrame(() => {
      raf = 0;
      // Пока движение гаснет, update сам просит следующий кадр событием change
      controls.update();
      renderer.render(scene, camera);
    });
  };
  controls.addEventListener("change", draw);
  controls.addEventListener("start", () => (touched = true));

  const fit = () => {
    camera.position.set(0.62, 0.62, 1);
    camera.lookAt(0, 0, 0);
    // Отойти ровно настолько, чтобы все углы модели попали в кадр: плоская пластина занимает экран, а не его середину
    const up = Math.tan((camera.fov * Math.PI) / 360), turned = camera.quaternion.clone().invert();
    const far = Math.max(...corners.map((c) => c.clone().applyQuaternion(turned)).map((c) => c.z + Math.max(Math.abs(c.x) / (up * camera.aspect), Math.abs(c.y) / up))) * 1.08;
    camera.position.setLength(far);
    camera.near = radius / 100;
    camera.far = far * 5 + radius * 2;
    camera.updateProjectionMatrix();
    controls.minDistance = radius * 0.1;
    controls.maxDistance = far * 5;
    controls.target.set(0, 0, 0);
    controls.saveState();
    controls.reset();
  };
  const room = new ResizeObserver(() => {
    const { clientWidth: w, clientHeight: h } = canvas.parentElement!;
    if (!w || !h) return;
    renderer.setSize(w, h);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    // Телефон повернули: нетронутая модель вписывается заново, повёрнутая рукой остаётся как есть
    if (!touched) fit();
    draw();
  });
  room.observe(canvas.parentElement!);
  canvas.addEventListener("webglcontextrestored", draw);
  const mine = (move: () => void) => () => ((touched = true), move());
  return {
    turn: (x, y) => mine(() => (controls.rotateLeft(x * 2 * Math.PI), controls.rotateUp(y * 2 * Math.PI)))(),
    closer: (yes) => mine(() => (yes ? controls.dollyIn(0.78) : controls.dollyOut(0.78)))(),
    reset: () => {
      touched = false;
      fit();
    },
    stop: () => {
      room.disconnect();
      cancelAnimationFrame(raf);
      canvas.removeEventListener("webglcontextrestored", draw);
      controls.dispose();
      drop(body);
      renderer.dispose();
      // Живых холстов браузер держит считаные штуки: пролистанные модели отдают своё сразу
      renderer.forceContextLoss();
    },
  };
}
