// Только имена, никогда не аргументы или разрешение на вызов. Личный профиль и профиль Jarvis здесь не нужны.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { codexEnv, type CodexDeps } from "./program.ts";

const run = promisify(execFile);
const parts = ["ClientRequest", "ServerRequest", "ClientNotification", "ServerNotification"];

export function methodNames(schema: unknown): string[] {
  const rows = (schema as { oneOf?: { properties?: { method?: { enum?: unknown[] } } }[] })?.oneOf;
  if (!Array.isArray(rows) || !rows.length) throw Error("Нет методов");
  return rows.map(r => {
    const ids = r?.properties?.method?.enum;
    if (!Array.isArray(ids) || ids.length !== 1 || typeof ids[0] !== "string" || !/^[\w./-]{1,180}$/.test(ids[0])) throw Error("Неполная схема");
    return ids[0];
  });
}

export async function protocolMethods(d: CodexDeps, exe: string, version: string): Promise<string[]> {
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "jarvis-schema-"));
  try {
    const opts = { cwd, env: codexEnv(d, cwd), timeout: 20e3, windowsHide: true };
    const out = path.join(cwd, "schema");
    await run(exe, ["app-server", "generate-json-schema", "--experimental", "--out", out], opts);
    // Во время обновления старый служебный процесс ещё может отвечать, а схема на диске уже новая.
    const { stdout } = await run(exe, ["--version"], opts);
    if (stdout.trim().split(/\s+/).at(-1) !== version) throw Error("Сменилась версия Codex");
    const names = await Promise.all(parts.map(async part => methodNames(JSON.parse(await fs.readFile(path.join(out, part + ".json"), "utf8")))));
    if (!names[0]!.includes("model/list")) throw Error("Нет каталога");
    return [...new Set(names.flat())].sort();
  } finally {
    await fs.rm(cwd, { force: true, recursive: true, maxRetries: 3 });
  }
}
