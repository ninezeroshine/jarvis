// show_files: агент прикладывает к ответу файлы с диска, владелец видит их карточками в разговоре. Один инструмент у
// ведущих и исполнителей всех программ. Байтов модель не получает: в ленту ложатся путь, размер и время, а открывает файл
// панель. Можно ли файл показывать, решает Viewer.toShow; право открыть его даёт сам элемент ленты (core/file-rights.ts).
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { z } from "zod";
import { sizeText } from "../attachments.ts";
import { failCode } from "../errors.ts";
import { insideDir, placeKey } from "../paths.ts";
import { redact } from "../redact.ts";
import type { ShownFile } from "../run-types.ts";
import { diskKey } from "../thumbs.ts";
import { defineTool, no, type ToolCtx } from "./types.ts";

export const SHOW_MAX = { call: 10, turn: 30 } as const;

const SHAPE = {
  files: z.array(z.object({
    path: z.string().min(1).max(1000).describe("полный путь к файлу; короткий считается от твоей рабочей папки"),
    caption: z.string().max(300).optional().describe("что это, в нескольких словах — подпись на карточке"),
  })).min(1).max(SHOW_MAX.call),
};

/** Страница тянет части из сети: с телефона они не загрузятся. Ссылки <a> сюда не входят. */
const FROM_WEB = /<(?:script|img|link|video|audio|source|iframe)\b[^>]*\s(?:src|href)\s*=\s*["']?(?:https?:)?\/\/|url\(\s*["']?(?:https?:)?\/\/|(?:@import|\bfrom)\s*["'](?:https?:)?\/\//i;

async function advice(f: ShownFile): Promise<string[]> {
  const web = f.kind === "html" && f.size < 8 << 20 && FROM_WEB.test(await fsp.readFile(f.path, "utf8").catch(() => ""));
  return [
    ...(web ? [`«${f.name}» берёт стили, скрипты или картинки из сети: с телефона владелец увидит страницу без них. Собери её целиком — всё нужное внутри файла или рядом с ним — и покажи снова.`] : []),
    ...(insideDir(placeKey(f.path), placeKey(os.tmpdir())) ? [`«${f.name}» лежит во временной папке и пропадёт через неделю: готовый результат положи в проект и покажи оттуда.`] : []),
  ];
}

export const showFiles = defineTool<typeof SHAPE, ToolCtx>({
  name: "show_files",
  description: `Показать владельцу файлы с этого компьютера карточками прямо в разговоре: фото, видео, звук, PDF, страницу HTML, 3D-модель, документ, таблицу. Владелец открывает и скачивает их из панели, в том числе с телефона, поэтому результат показывай этим инструментом, а не путём в тексте. До ${SHOW_MAX.call} файлов за вызов и ${SHOW_MAX.turn} за ход; папку не показать — назови файлы. Годится любой файл компьютера, о котором просит владелец; файлы с ключами и служебные папки программ закрыты. Копия не делается: перенесёшь или удалишь файл — карточка его не откроет. Код и правки не показывай: их видно в шагах.`,
  shape: SHAPE,
  scope: "all",
  morning: "В утреннем обходе владелец этой ленты не видит: назови файл полным путём в сводке.",
  run: async ({ files }, { run, host }) => {
    const { viewer, thumbs } = host.d;
    if (!viewer) return no("Показ файлов сейчас недоступен: назови полный путь в ответе.");
    const over = (n: number) => {
      const left = SHOW_MAX.turn - run.shownInTurn();
      return left < n && no(`За ход показывается до ${SHOW_MAX.turn} файлов, осталось ${Math.max(0, left)}. Покажи главное, остальное назови в ответе папкой.`);
    };
    const early = over(files.length);
    if (early) return early;
    const good = new Map<string, ShownFile>();
    const bad: string[] = [];
    for (const { path: asked, caption } of files) {
      try {
        const f = await viewer.toShow(asked, run.cwd);
        const words = redact(caption?.trim() ?? "");
        good.set(f.path.toLowerCase(), { ...f, ...(words ? { caption: words } : {}) });
      } catch (e) {
        if (!failCode(e)) console.error("[show_files]", e);
        bad.push(`${path.basename(asked)} — ${failCode(e) ? (e as Error).message : "файл не прочитался."}`);
      }
    }
    const shown = [...good.values()];
    // Пока файлы проверялись, место мог занять соседний вызов того же хода: счёт и запись в ленту идут без ожидания между ними
    const late = over(shown.length);
    if (late) return late;
    if (shown.length) run.showFiles(shown);
    // Миниатюра снимается сразу: файл могут удалить раньше, чем владелец откроет разговор
    for (const f of shown) if (f.kind === "image" || f.kind === "pdf") void thumbs?.get(diskKey(f), f.path, f.kind);
    const tips = (await Promise.all(shown.map(advice))).flat();
    const text = [
      shown.length ? `Владелец видит карточками: ${shown.map((f) => `${f.name} (${sizeText(f.size)})`).join(", ")}. Пути и содержимое в ответе не повторяй.` : "Ничего не показано.",
      ...(bad.length ? [`Не показано:\n${bad.map((b) => `- ${b}`).join("\n")}`] : []),
      ...tips,
    ].join("\n");
    return { ok: shown.length > 0, text };
  },
});
