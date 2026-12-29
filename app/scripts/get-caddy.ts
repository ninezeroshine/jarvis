// Запасной путь к кнопке «Установить программу связи»: `npm run remote:caddy`. Код один и тот же — core/remote/caddy.ts.
import path from "node:path";
import { paths } from "../core/paths.ts";
import { installCaddy, VERSION } from "../core/remote/caddy.ts";

try {
  console.log(`Скачиваю Caddy ${VERSION}…`);
  console.log(`Готово: ${await installCaddy(path.join(paths.data, "remote"))}. Стояла другая версия — выключи и включи доступ издалека; первую Jarvis подхватит сам за несколько секунд`);
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
