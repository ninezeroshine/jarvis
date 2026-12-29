// 3D-модель: STL, GLB и 3MF. Не разобралась — снимок пластины из самого 3MF, а без него карточка со «Скачать».
import { Minus, Plus, RotateCcw } from "lucide-react";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { extOf } from "../../lib/filetext.ts";
import type { Shown } from "../../lib/files.ts";
import { plural } from "../../lib/format.ts";
import { touch } from "../../lib/phone.ts";
import { Miss, Wait, useLoad } from "./parts.tsx";
import { Picture } from "./Picture.tsx";
import type { ViewProps } from "./registry.tsx";
import { fromGlb, fromPlate, fromStl, stage, type Solid, type Stage } from "./scene.ts";
import type { Plate, Question } from "./threemf.worker.ts";
import { askWorker, instead, said } from "./worker.ts";

type Got = { solid: Solid } | { why: string; picture?: string };

const askPlate = (q: Question, stop: AbortSignal) => askWorker<Plate>(new Worker(new URL("./threemf.worker.ts", import.meta.url), { type: "module" }), q, stop);
const askPoints = (file: ArrayBuffer, stop: AbortSignal) => askWorker<Float32Array>(new Worker(new URL("./stl.worker.ts", import.meta.url), { type: "module" }), file, stop);
async function open3mf(file: ArrayBuffer, stop: AbortSignal): Promise<Got> {
  // Памяти на модель может не хватить вместе с потоком: снимок тогда достаёт второй
  const plate = await askPlate({ file }, stop).catch((e: Error) => askPlate({ file, picture: true }, stop).then((p) => ({ ...p, why: e.message }), () => ({ meshes: [], parts: [], why: e.message }) as Plate));
  if (!plate.why)
    try {
      return { solid: fromPlate(plate) };
    } catch (e) {
      plate.why = said(e);
    }
  return { why: plate.why, picture: plate.picture && URL.createObjectURL(new Blob([plate.picture as BlobPart], { type: "image/png" })) };
}
async function open(f: Shown, onPct: (pct: number) => void, stop: AbortSignal): Promise<Got> {
  const file = await (await f.blob(onPct, stop)).arrayBuffer();
  const ext = extOf(f.name);
  if (ext === "3mf") return open3mf(file, stop);
  try {
    return { solid: ext === "glb" ? await fromGlb(file) : fromStl(await askPoints(file, stop)) };
  } catch (e) {
    return { why: said(e) };
  }
}

const mm = (n: number) => n.toLocaleString("ru-RU", { maximumFractionDigits: n < 100 ? 1 : 0 });

export default function ModelView({ f, bad }: ViewProps) {
  const { data, error, pct, retry } = useLoad((onPct, stop) => open(f, onPct, stop), [f]);
  const picture = data && "picture" in data ? data.picture : undefined;
  useEffect(() => () => void (picture && URL.revokeObjectURL(picture)), [picture]);
  const lost = data && "why" in data && !picture ? data.why : "";
  useEffect(() => {
    if (lost) bad(instead("Модель не показать.", lost));
  }, [lost, bad]);
  if (error) return <Miss error={error} retry={retry} />;
  if (!data || lost) return <Wait pct={pct} />;
  if ("solid" in data) return <Turntable solid={data.solid} name={f.name} bad={bad} />;
  return (
    <>
      <p className="fv-cut" role="note">
        Это снимок пластины из самого файла. {data.why}
      </p>
      <Picture src={picture!} name={f.name} onBad={() => bad(instead("Модель не показать.", data.why))} />
    </>
  );
}

const TURN: Record<string, [number, number]> = { ArrowLeft: [0.04, 0], ArrowRight: [-0.04, 0], ArrowUp: [0, 0.03], ArrowDown: [0, -0.03] };

function Turntable({ solid, name, bad }: { solid: Solid; name: string; bad: (why: string) => void }) {
  const box = useRef<HTMLDivElement>(null);
  const [on, setOn] = useState<Stage>();
  useEffect(() => {
    // Холст свой на каждый показ: отпущенный WebGL на том же холсте уже не завести
    const canvas = document.createElement("canvas");
    box.current!.append(canvas);
    let s: Stage | undefined;
    try {
      setOn((s = stage(canvas, solid)));
    } catch {
      bad("Модель не показать: в этом браузере выключена 3D-графика.");
    }
    return () => {
      s?.stop();
      canvas.remove();
    };
  }, [solid, bad]);
  const [w, d, h] = solid.size;
  const many = (solid.plates ?? 0) > 1 && solid.plates;
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.ctrlKey || e.metaKey || e.altKey || !on) return;
    const turn = TURN[e.key];
    if (turn) on.turn(...turn);
    else if (e.key === "+" || e.key === "=") on.closer(true);
    else if (e.key === "-") on.closer(false);
    else if (e.key === "0") on.reset();
    else return;
    e.preventDefault();
  };
  return (
    <div className="fv-pic" onKeyDown={onKeyDown}>
      <div ref={box} className="fv-model" data-own-touch tabIndex={0} role="group" aria-label={`Модель ${name}: стрелки поворачивают, плюс и минус приближают и отдаляют, ноль возвращает вид`} />
      <div className="fv-zoom">
        <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => on?.closer(false)} aria-label="Дальше">
          <Minus />
        </button>
        <button type="button" className="btn btn-ghost btn-sm btn-icon" onClick={() => on?.closer(true)} aria-label="Ближе">
          <Plus />
        </button>
        <button type="button" className={`btn btn-ghost btn-sm ${touch() ? "btn-icon" : ""}`} onClick={() => on?.reset()} aria-label="Сбросить вид">
          <RotateCcw /> {!touch() && "Сбросить вид"}
        </button>
        <span className="faint num" title={many ? "Пластины разложены рядом: это размер всей раскладки" : "Ширина × глубина × высота"}>
          {many && `${many} ${plural(many, ["пластина", "пластины", "пластин"])} · `}
          {mm(w)} × {mm(d)} × {mm(h)} мм
        </span>
      </div>
    </div>
  );
}
