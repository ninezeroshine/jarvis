// Папка памяти для проверок — заготовка templates/agent: она есть в любой копии репозитория и в публичной версии, где папки
// agent/ нет. Проверки её только читают. Подключается первой: core/paths.ts выбирает папку при загрузке, и без переменной
// проверки читали бы настройки владельца, а от них зависел бы и результат. Заданную не трогает: темы со своим ядром ставят её сами.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

process.env.JARVIS_MEMORY ??= path.join(import.meta.dirname, "..", "..", "..", "templates", "agent");

// Проверки идут и из запуска Jarvis, а он уже получил свой потолок Workflow: с ним пропажа потолка в коде была бы не видна
delete process.env.CLAUDE_CODE_WORKFLOW_MAX_CONCURRENT_AGENTS;

// Каждая дорожка, повтор и дочерний процесс получают свою папку данных до импорта paths.ts. Временная папка — в ней же:
// всё, что тема не убрала сама, уходит вместе с ней при выходе
export const checkLocal = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-check-local-"));
process.once("exit", () => fs.rmSync(checkLocal, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
process.env.LOCALAPPDATA = checkLocal;
fs.mkdirSync(path.join(checkLocal, "Temp"));
process.env.TEMP = process.env.TMP = process.env.TMPDIR = path.join(checkLocal, "Temp");
