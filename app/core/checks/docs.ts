// Актуальность правил проекта: памятка CLAUDE.md и справочники docs/boundaries/ против кода.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MEMO_MAX, docProblems } from "../docs.ts";
import { CORE_DIR, ok } from "./kit.ts";

export async function docs() {
  // Актуальность правил проекта: памятка CLAUDE.md и справочники docs/boundaries/ против кода.
  {
    const live = docProblems(path.resolve(CORE_DIR, "../.."));
    ok("правила проекта: CLAUDE.md не выше потолка, оглавление совпадает с docs/boundaries/", () => assert.deepEqual([...live.size, ...live.toc], []));
    ok("правила проекта: пути core/… и web/src/… из памятки и справочников существуют", () => assert.deepEqual(live.paths, []));
    ok("правила проекта: имена в форме «(`имя` в `core/файл.ts`)» находятся в названном файле", () => assert.deepEqual(live.names, []));

    const root = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-docs-"));
    fs.mkdirSync(path.join(root, "docs/boundaries"), { recursive: true });
    fs.mkdirSync(path.join(root, "app/core/sub"), { recursive: true });
    fs.writeFileSync(path.join(root, "app/core/x.ts"), "export const realName = 1; export class Run { retire() {} }\n");
    fs.writeFileSync(path.join(root, "app/core/sub/y.ts"), "export const deep = 2;\n");
    const memo = (extra: string) => fs.writeFileSync(path.join(root, "CLAUDE.md"), `# M\n\n- [a](docs/boundaries/a.md) — a\n${extra}`);
    memo("- [c](docs/boundaries/c.md) — нет файла\n");
    fs.writeFileSync(path.join(root, "docs/boundaries/a.md"), [
      "- Правило (`realName`, `Run.retire` и `deep` в `core/x.ts`). Путь `core/sub/y.ts`, папка `core/sub/`.",
      "- Соседи (`core/sub/y.ts`, `realName` в `core/x.ts`), имя в папке (`deep` в `core/sub/`), многоточие `core/…` не путь.",
      "- Устарело (`ghostName` в `core/x.ts`), путь `core/gone.ts`, папка (`nowhere` в `core/sub/`).",
    ].join("\n"));
    fs.writeFileSync(path.join(root, "docs/boundaries/b.md"), "без ссылки\n");
    const bad = docProblems(root);
    memo(`${"я".repeat(MEMO_MAX / 2)}\n`);
    fs.rmSync(path.join(root, "docs/boundaries/b.md"));
    const big = docProblems(root);
    fs.rmSync(root, { recursive: true, force: true });
    ok("правила проекта: сверка ловит лишний и потерянный справочник, несуществующий путь, пропавшее имя и раздутую памятку; живые имена, папки и соседний путь в списке не задевает", () => {
      assert.deepEqual(bad.size, []);
      assert.deepEqual(bad.toc, ["оглавление ведёт на несуществующий docs/boundaries/c.md", "docs/boundaries/b.md нет в оглавлении CLAUDE.md"]);
      assert.deepEqual(bad.paths, ["docs/boundaries/a.md: нет app/core/gone.ts"]);
      assert.deepEqual(bad.names, [
        "docs/boundaries/a.md: `deep` не найдено в core/x.ts (deep)",
        "docs/boundaries/a.md: `ghostName` не найдено в core/x.ts (ghostName)",
        "docs/boundaries/a.md: `nowhere` не найдено в core/sub/ (nowhere)",
      ]);
      assert.equal(big.size.length, 1);
      assert.deepEqual(big.toc, []);
    });
  }
}
