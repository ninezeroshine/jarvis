// Подставной Tailscale стенда (scripts/remote-stand.ts): настоящая команда открыла бы этот компьютер в интернет. Ролей две.
// `node --import` в ядре стенда подменяет ему команду tailscale этим же файлом. Запущенный как команда, на status он называет имя
// компьютера, а на funnel открывает его адрес: TLS держит та же Caddy стенда со своим корнем, запросы идут на слушатель входа.
import { registerHooks } from "node:module";
import path from "node:path";
import { Funnel as RealFunnel } from "../core/remote/funnel.ts";
import { keep } from "../core/remote/link.ts";
import { caddyConfig } from "../core/remote/tunnel.ts";

const NAME = "my-pc.tail1234.ts.net";

export class Funnel extends RealFunnel {
  constructor(d) {
    super({ ...d, program: () => [process.execPath, import.meta.filename, process.env.LOCALAPPDATA, String(Number(process.env.JARVIS_PORT) + 1)], outside: async () => "unknown" });
  }
}

if (process.argv[1] !== import.meta.filename) registerHooks({ resolve: (name, ctx, next) => (name === "./funnel.ts" ? { url: import.meta.url, shortCircuit: true } : next(name, ctx)) });
else {
  const [local, port, command, ...rest] = process.argv.slice(2), dir = path.join(local, "Jarvis", "remote");
  if (command === "status") console.log(JSON.stringify({ BackendState: "Running", Self: { DNSName: `${NAME}.` } }));
  else {
    const conf = caddyConfig({ name: NAME, port: Number(port), to: Number(new URL(rest.at(-1)).port), dir: path.join(dir, "caddy"), ownCert: true });
    keep([path.join(dir, "bin", "caddy.exe"), "run", "--config", "-"], JSON.stringify(conf), (s) => console.error(s), () => process.exit(1));
    console.log("Available on the internet:");
  }
}
