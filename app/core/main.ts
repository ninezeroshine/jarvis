// До захвата порта и замены зависимостей загружаем только код без внешних пакетов.
import path from "node:path";
import { HOST, OWN_PORT, PORT } from "./paths.ts";
import { hold, stuckServer } from "./http.ts";
import { DependenciesStuck, refuseHalfUpdate, refuseUnfinished, takeNextDependencies } from "./dependencies.ts";

// Порт — раньше всего, что пишет на диск (настройки, память, очередь, журналы запусков): второе ядро на тех же папках
// выходит здесь, ничего не тронув. Запросы, пришедшие до готовности, ждут конца main.
const { serve } = await hold(PORT, HOST).catch((e: NodeJS.ErrnoException) => {
  console.error(e.code === "EADDRINUSE" ? `[jarvis] порт ${PORT} занят: Jarvis уже запущен, или порт держит другая программа. Это ядро ничего не изменило и выходит` : e);
  process.exit(1);
});

const app = path.dirname(import.meta.dirname);
const managed = process.env.JARVIS_MANAGED === "1";
try {
  const owner = PORT === OWN_PORT || managed;
  if (!owner) refuseUnfinished(app);
  const problem = owner ? takeNextDependencies(app) : null;
  // Новые пакеты не встали и причина названа — ядро работает на прежних, как и сказано
  if (owner && !problem) refuseHalfUpdate(app);
  const { main } = await import("./runtime.ts");
  await main(serve, problem);
} catch (e) {
  console.error(e);
  if (!(e instanceof DependenciesStuck)) process.exit(1);
  // Непроверенные пакеты не импортируются, и по кругу ядро не перезапускается: страница с причиной ждёт владельца
  serve(stuckServer(e, managed, (code) => process.exit(code)));
}
