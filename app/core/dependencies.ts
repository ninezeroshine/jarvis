// До импорта SDK. Подготовка публикует метку только после успешного npm ci.
import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { move } from "./panel-build.ts";

export const READY = ".jarvis-ready";
export const lockId = (app: string) => createHash("sha256").update(fs.readFileSync(path.join(app, "package-lock.json"))).digest("hex");

function directory(dir: string) {
  if (!fs.lstatSync(dir).isDirectory()) throw Error("вместо папки обнаружена ссылка или файл");
}

// Не спускаемся по ссылкам, в том числе по junction на чужие зависимости.
export function removeTree(dir: string) {
  directory(dir);
  function check(root: string) {
    for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
      if (entry.isSymbolicLink()) throw Error("в папке есть ссылка");
      if (entry.isDirectory()) check(path.join(root, entry.name));
    }
  }
  check(dir);
  fs.rmSync(dir, { recursive: true, maxRetries: 5, retryDelay: 100 });
}

function probe(app: string) {
  // Отдельный процесс: не оставляем модули в кэше ядра, если придётся откатиться.
  execFileSync(process.execPath, ["--input-type=module", "-e", 'import {query} from "@anthropic-ai/claude-agent-sdk"; import {z} from "zod"; import {PDFiumLibrary} from "@hyzyla/pdfium"; import {verifyAuthenticationResponse} from "@simplewebauthn/server"'], {
    cwd: app, windowsHide: true, timeout: 60000, stdio: "ignore",
  });
}

/**
 * На месте node_modules стоит непроверенная папка или не стоит никакой, а вернуть прежнюю не вышло: импортировать её ядро
 * не будет. Слова — для владельца.
 */
export class DependenciesStuck extends Error {
  /** Что выполнить руками. Пусто — хватит кнопки: следующий старт продолжит сам. */
  steps: { text: string; command: string }[] = [];
}

/** Версия Jarvis, под которую стоят нынешние пакеты: её пишет рядом с ними npm. */
export function versionOf(app: string): string | null {
  try {
    const { version } = JSON.parse(fs.readFileSync(path.join(app, "node_modules", ".package-lock.json"), "utf8")) as { version?: unknown };
    return typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version : null;
  } catch {
    return null;
  }
}

/**
 * Код новый, а пакеты прежние: `git pull` прошёл, а установка остановилась — порт был занят или оборвался npm ci. Ядро на них
 * поднялось бы, но с прежней панелью и без новых возможностей, и владелец принял бы это за готовое обновление.
 */
export function refuseHalfUpdate(app: string) {
  const { version, dependencies } = JSON.parse(fs.readFileSync(path.join(app, "package.json"), "utf8")) as { version: string; dependencies: Record<string, string> };
  if (Object.keys(dependencies).every((name) => fs.existsSync(path.join(app, "node_modules", name, "package.json")))) return;
  const was = versionOf(app);
  const e = new DependenciesStuck(was && was !== version ? `Код Jarvis уже ${version}, а пакеты и панель остались от ${was}: установка не закончена.` : "Пакеты Jarvis стоят не все: установка не закончена.");
  e.steps = [{ text: `Закрой Jarvis кнопкой, открой PowerShell в папке ${path.dirname(app)} и выполни:`, command: "powershell -ExecutionPolicy Bypass -File install.ps1" }];
  if (was && was !== version) e.steps.push({ text: `Или вернись на ${was} и запусти Jarvis как обычно:`, command: `git reset --keep v${was}` });
  throw e;
}

/**
 * Стенд на другом порту сам пакеты не меняет, но и непроверенные не импортирует. Папка бывает ссылкой на зависимости другой
 * копии: метка тогда лежит рядом с ними.
 */
export function refuseUnfinished(app: string) {
  const live = path.join(app, "node_modules");
  const real = fs.existsSync(live) ? fs.realpathSync(live) : live;
  if ([live, real].some((p) => fs.existsSync(p + ".pending")))
    throw new DependenciesStuck("Установка новых пакетов не закончена, а это ядро запущено на другом порту и заканчивать её не будет. Запусти Jarvis обычным способом: он проверит пакеты.");
}

/**
 * Поставить готовую папку на место прежней. Метка node_modules.pending лежит на диске от первого переименования до конца
 * проверки: ядро, снятое посередине, оставило бы новую папку непроверенной, и следующий старт принял бы её молча.
 * В метке — «1», а повторная проверка пишет «2»: снова оборвалась — папка возвращается без третьей попытки, иначе старт
 * падал бы на ней по кругу. Прежняя папка до снятия метки не удаляется. Не вышло и вернуть её — исключение
 * DependenciesStuck: ядро с такой папкой не стартует.
 */
export function takeNextDependencies(app: string, verify = probe): string | null {
  const live = path.join(app, "node_modules"), next = live + ".next", prev = live + ".prev", pending = live + ".pending";
  // flush: после отключения питания метка не должна оказаться моложе переименований
  const mark = (n: "1" | "2") => fs.writeFileSync(pending, n, { flush: true });
  const settled = () => fs.rmSync(pending, { force: true });
  try {
    // Если процесс прервали между двумя переименованиями, сначала вернём рабочую копию.
    if (!fs.existsSync(live) && fs.existsSync(prev)) {
      directory(prev);
      move(prev, live);
      settled();
      return "Установка зависимостей прервалась. Jarvis вернул прежнюю версию.";
    }
    if (fs.existsSync(pending)) {
      // Прежней рядом нет — до переименований дело не дошло, на месте она и стоит
      if (fs.existsSync(prev)) {
        directory(live);
        directory(prev);
        const again = fs.readFileSync(pending, "utf8") !== "1";
        mark("2");
        try {
          if (again) throw Error("проверка обрывалась дважды");
          verify(app);
        } catch {
          // Не в node_modules.next: оттуда следующий старт взял бы её снова
          const bad = `${live}.failed-${Date.now()}`;
          move(live, bad);
          move(prev, live);
          settled();
          return `Установка зависимостей прервалась, а новые пакеты не прошли проверку. Jarvis вернул прежнюю версию. Новая лежит в ${path.basename(bad)}, её можно удалить.`;
        }
        settled();
        console.log("[jarvis] прерванная установка зависимостей проверена и принята, прежние в node_modules.prev");
        return null;
      }
      settled();
    }
    if (!fs.existsSync(next)) return null;
    directory(next);
    const ready = path.join(next, READY);
    if (!fs.existsSync(ready)) return null;
    if (fs.readFileSync(ready, "utf8") !== lockId(app)) throw Error("изменился package-lock.json");
    directory(live);
    if (fs.existsSync(prev)) removeTree(prev);
    mark("1");
    move(live, prev);
    try {
      move(next, live);
      try {
        verify(app);
      } catch {
        move(live, next);
        throw Error("проверка новых пакетов не прошла");
      }
    } catch (e) {
      move(prev, live);
      settled();
      throw e;
    }
    settled();
    console.log("[jarvis] зависимости обновлены, прежние в node_modules.prev");
    return null;
  } catch (e) {
    const why = (e as NodeJS.ErrnoException).code ?? (e as Error).message;
    // Прежняя папка на месте: переименование не началось или уже отыграно назад. Метку может держать другая программа — с
    // проверенной папкой ядро работает и так, а метку снимет следующий старт
    if (fs.existsSync(live) && !(fs.existsSync(pending) && fs.existsSync(prev))) {
      try {
        settled();
      } catch {
        console.error("[jarvis] метка node_modules.pending занята другой программой: снимет её следующий старт");
      }
    }
    else if (fs.existsSync(prev)) throw new DependenciesStuck(`Установка новых пакетов прервалась, а вернуть прежние не вышло: их папку держит другая программа (${why}).`);
    return `Не удалось обновить зависимости (${why}). Jarvis использует прежнюю версию.`;
  }
}
