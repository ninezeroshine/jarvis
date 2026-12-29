// Занят ли порт команды: после падения ядра её сервер мог остаться работать, и новый запуск упёрся бы в него.
import { execFile } from "node:child_process";
import net from "node:net";
import path from "node:path";

const PROBE_MS = 500;

/** Порты, названные в тексте команды или в адресах: «--port 5173», «PORT=3000», «http://localhost:8000/». */
export function portsIn(text: string): number[] {
  const all = [...text.matchAll(/(?:--port[\s=]+|\bPORT\s*=\s*|:\/\/(?:[\w.-]+|\[[\da-f:]+\]):)(\d{2,5})\b/g)].map((m) => Number(m[1]));
  return [...new Set(all.filter((n) => n > 0 && n < 65536))];
}

const answers = (port: number, host: string) =>
  new Promise<boolean>((done) => {
    const s = net.connect({ port, host });
    const end = (yes: boolean) => (s.destroy(), done(yes));
    s.setTimeout(PROBE_MS, () => end(false));
    s.once("connect", () => end(true));
    s.once("error", () => end(false));
  });

/** Номер процесса, который слушает порт, из вывода netstat: слова состояния Windows переводит, а внешний адрес «:0» — нет. */
export function listenerIn(netstat: string, port: number): number | null {
  for (const l of netstat.split("\n")) {
    const [, local = "", remote = "", , pid] = l.trim().split(/\s+/);
    if (local.endsWith(`:${port}`) && remote.endsWith(":0") && Number(pid) > 0) return Number(pid);
  }
  return null;
}

const run = (file: string, args: string[]) => new Promise<string>((done) => execFile(path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", file), args, { windowsHide: true, timeout: 5000 }, (_, out) => done(String(out ?? ""))));

/** Кто слушает порт: «node.exe (PID 1234)»; null — не узнать. */
async function holder(port: number): Promise<string | null> {
  if (process.platform !== "win32") return null;
  const pid = listenerIn(await run("netstat.exe", ["-ano", "-p", "TCP"]), port) ?? listenerIn(await run("netstat.exe", ["-ano", "-p", "TCPv6"]), port);
  if (!pid) return null;
  const name = /^"([^"]+)"/.exec((await run("tasklist.exe", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"])).trim())?.[1];
  return name ? `${name} (PID ${pid})` : `процесс с номером ${pid}`;
}

/** Первый занятый порт из названных и кто его держит; null — все свободны. */
export async function takenPort(ports: number[]): Promise<{ port: number; who: string | null } | null> {
  for (const port of ports) if ((await Promise.all([answers(port, "127.0.0.1"), answers(port, "::1")])).includes(true)) return { port, who: await holder(port) };
  return null;
}
