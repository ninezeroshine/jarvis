// Настройки, модели и программы движков, лимиты, «Арсенал».
import type { Consultants } from "../consult.ts";
import type { Control, SettingsPatch } from "../control.ts";
import { fail } from "../errors.ts";
import { Reply, type Route } from "../http.ts";
import type { Limits } from "../limits.ts";
import { patchNeedsProof } from "../settings-patch.ts";

export interface SettingsDeps {
  control: Pick<Control, "models" | "engineStatus" | "engineLogin" | "limitEngines" | "meterWait">;
  consultants: Pick<Consultants, "refreshLimits">;
  /** Настройки с состоянием, которое показывает панель. */
  view: () => unknown;
  apply: (b: SettingsPatch) => Promise<unknown>;
  arsenal: () => unknown;
  limits: () => Limits | null;
  /** Спросить лимит Claude, лимит программ (id — одной), перечитать записанные замеры. Модель не вызывается нигде. */
  probe: { claude: () => Promise<{ ok: boolean; error?: string }>; engines: (id?: string) => Promise<void>; reread: () => Promise<void> };
}

const ENGINE = "/api/engines/([a-z][a-z0-9-]{0,30})";

export function settingsRoutes(d: SettingsDeps): Route[] {
  const { control, probe } = d;
  return [
    { method: "GET", away: "open", path: "/api/settings", need: "open", run: () => d.view() },
    {
      // Какие поля издалека просят отпечаток, сказано у списка полей (core/settings-patch.ts)
      method: "POST", away: ({ b }) => (patchNeedsProof(b) ? "confirm" : "open"), path: "/api/settings",
      run: async ({ b }) => {
        // Допуск меняет control.setAccess: с ним перепроверяются открытые карточки вкладки. Правка поля в обход их бы забыла
        if (Object.hasOwn(b, "jarvisAccess")) throw fail("Уровень допуска Джарвиса меняется отдельным запросом /api/leads/jarvis");
        // Тело уходит как есть: список полей и форму каждого держит planSettings (core/settings-patch.ts)
        await d.apply(b as SettingsPatch);
        return d.view();
      },
    },
    { method: "GET", away: "open", path: "/api/models", need: "open", run: ({ url }) => control.models(url.searchParams.get("refresh") === "1") },
    { method: "GET", away: "open", path: "/api/arsenal", need: "open", run: () => d.arsenal() },
    // Карточка подписки программы в настройках: вход, тариф, лимиты. В ответе почта владельца — только с x-jarvis.
    // Модель не вызывается; вход — ссылка для браузера владельца, токены хранит сама программа. Издалека вход в программы закрыт
    { method: "GET", away: "open", path: `${ENGINE}/status`, run: ({ at }) => control.engineStatus(at[0]) },
    { method: "POST", path: `${ENGINE}/login`, run: async ({ at }) => (await control.engineLogin(at[0])) ?? { ok: true } },
    { method: "POST", path: `${ENGINE}/login/cancel`, run: async ({ at }) => (await control.engineLogin(at[0], true)) ?? { ok: true } },
    {
      // «Уточнить» спрашивает и Claude Code, и включённые программы-исполнители; ответ 200/502 — по лимиту Claude,
      // сбой другой программы остаётся в её строке. Выключенный Claude Code не зовётся: 409 со словами, остальные уточнены.
      method: "POST", away: "open", path: "/api/limits/probe", body: "raw",
      run: async () => {
        const wait = control.meterWait();
        const [r] = await Promise.all([wait ? { ok: false, error: `Лимит Claude не уточнён — ${wait}` } : probe.claude(), probe.engines()]);
        await probe.reread();
        return new Reply(r.ok ? 200 : wait ? 409 : 502, { ...r, limits: d.limits() });
      },
    },
    {
      // Только лимит одной программы, по кнопке в её блоке настроек
      method: "POST", away: "open", path: "/api/limits/engines/([a-z][a-z0-9-]{0,30})", body: "raw",
      run: async ({ at: [id] }) => {
        if (!control.limitEngines().some((e) => e.id === id)) throw fail("Программа выключена или лимит не отдаёт");
        await probe.engines(id);
        const limits = d.limits();
        const error = limits?.engines.find((e) => e.engine === id)?.probe.lastError;
        return new Reply(error ? 502 : 200, { ok: !error, ...(error ? { error } : {}), limits });
      },
    },
    {
      // Остаток лимита консультанта: ядро спрашивает его у программы консультанта
      method: "POST", away: "open", path: "/api/consultants/([a-z][a-z0-9-]{0,30})/limits",
      run: async ({ at }) => {
        await d.consultants.refreshLimits(at[0]);
        return d.view();
      },
    },
  ];
}
