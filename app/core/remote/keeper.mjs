// Сторож одной программы связи (Caddy, ssh или Tailscale Funnel): живёт, пока открыт его stdin, то есть пока живо ядро. Ядро
// вышло или его убили — система закрывает канал, и сторож гасит программу. Запуск: node keeper.mjs <текст на вход> <программа> <аргументы…>
import { spawn } from "node:child_process";

const [input, exe, ...args] = process.argv.slice(2);
const child = spawn(exe, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
const end = () => {
  child.kill();
  // Не погасла — выйти всё равно: живое ядро добьёт её по номеру
  setTimeout(() => process.exit(1), 2000).unref();
};
/** Выйти, когда сказанное дошло до ядра: последняя строка программы — часто и есть причина. */
const over = (what, code) => process.stdout.write(`end ${what}\n`, () => process.exit(code));
child.once("error", (e) => over(e.code ?? "сбой", 1));
child.once("spawn", () => console.log(`pid ${child.pid}`));
child.once("close", (code) => over(code, 0));
child.stdin.on("error", () => undefined);
child.stdin.end(input);
child.stdout.pipe(process.stdout);
child.stderr.pipe(process.stdout);
// Ядра больше нет: писать некому, и сбой записи не должен опередить гашение
process.stdout.on("error", () => undefined);
process.stdin.on("error", end).once("close", end).resume();
