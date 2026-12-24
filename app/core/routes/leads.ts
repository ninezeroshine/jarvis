// Ведущие — Джарвис (id jarvis) и помощники владельца — и их будильники. Договор с панелью — docs/boundaries/leads.md, alarms.md.
import type { Alarms } from "../alarms.ts";
import type { Control, SettingsPatch } from "../control.ts";
import { fail } from "../errors.ts";
import { Reply, str, type Route } from "../http.ts";
import { message } from "./runs.ts";

export interface LeadDeps {
  control: Pick<Control, "models" | "leadsView" | "createLead" | "updateLead" | "ownerSend" | "newLeadRun" | "handoffLead" | "stayLead" | "restoreLead" | "closeLead" | "setAccess" | "readLetterNow">;
  /** Правка настроек: модель, уровень и резервы Джарвиса живут там. */
  applySettings: (b: SettingsPatch) => Promise<unknown>;
}

const LEAD = "/api/leads/([a-z0-9]{1,20})";

export function leadRoutes({ control, applySettings }: LeadDeps): Route[] {
  return [
    {
      method: "POST", path: "/api/leads",
      run: async ({ b }) => {
        await control.models(); // модель помощника сверяется со списком Claude Code
        return { lead: control.createLead(b) };
      },
    },
    {
      method: "POST", path: LEAD,
      run: async ({ at: [id], b }) => {
        // Уровень допуска вкладки (core/access.ts) — только этим маршрутом, отдельным запросом: Джарвису и помощнику одинаково.
        // Открытые карточки вкладки ядро перепроверяет сразу и отвечает, сколько из них закрылось.
        if (b.access !== undefined) {
          if (Object.keys(b).length > 1) throw fail("Уровень допуска меняется отдельным запросом");
          const closed = await control.setAccess(id, b.access);
          return { lead: control.leadsView().find((l) => l.id === id), closed };
        }
        if (id === "jarvis") {
          // Модель, уровень и резервы Джарвиса — его роль в настройках: тот же путь, что у панели настроек и self_config
          if (b.name !== undefined) throw fail("Джарвиса нельзя переименовать и закрыть");
          // Форму и модели проверяет правка настроек
          const lead = Object.fromEntries((["model", "effort", "fallbacks"] as const).filter((k) => b[k] !== undefined).map((k) => [k, b[k]]));
          await applySettings({ roles: { lead } });
          return { lead: control.leadsView()[0] };
        }
        await control.models();
        return { lead: await control.updateLead(id, b) };
      },
    },
    // Сообщение владельца: с ним уходит сохранённый разбор «От тебя» этого ведущего
    { method: "POST", path: `${LEAD}/send`, run: ({ at, b }) => ({ runId: control.ownerSend(at[0], ...message(b)).id }) },
    { method: "POST", path: `${LEAD}/new`, run: ({ at }) => ({ runId: control.newLeadRun(at[0]).id }) },
    { method: "POST", path: `${LEAD}/handoff`, run: ({ at }) => control.handoffLead(at[0]) },
    // «Остаться в старом» у чипа автопересменки: следующее сообщение — в прежний разговор
    { method: "POST", path: `${LEAD}/stay`, run: ({ at }) => ({ lead: control.stayLead(at[0]) }) },
    {
      // «Вернуть прошлый разговор» под заметкой пересменки: прошлая сессия поднимается resume, модель зовёт следующий ход
      method: "POST", path: `${LEAD}/restore`,
      run: ({ at, b }) => {
        const from = str(b.from, 20);
        if (!/^[\w-]{1,20}$/.test(from)) throw fail("Нет прошлого разговора");
        return { runId: control.restoreLead(at[0], from).id };
      },
    },
    {
      method: "POST", path: `${LEAD}/close`,
      run: ({ at, b }) => {
        try {
          control.closeLead(at[0], b.force === true);
        } catch (e) {
          // Есть что останавливать: панель переспросит владельца с последствием и повторит с force
          if ((e as { confirm?: unknown }).confirm === true) return new Reply(409, { error: (e as Error).message, confirm: true });
          throw e;
        }
        return { ok: true };
      },
    },
    // «Разобрать сейчас» у письма между ведущими: клик владельца начинает ход получателя
    { method: "POST", path: `${LEAD}/letters/([\\w-]{8,60})`, run: ({ at }) => ({ runId: control.readLetterNow(at[0], at[1]).id }) },
  ];
}

/** Будильники ведущих: список, «Снять» и «Изменить» владельца (порог, время, циклы, срок жизни). */
export function alarmRoutes(al: Pick<Alarms, "view" | "cancel" | "patch">): Route[] {
  const ID = "/api/alarms/([\\w-]{4,20})";
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  return [
    { method: "GET", path: "/api/alarms", need: "open", run: () => al.view() },
    {
      method: "DELETE", path: ID,
      run: ({ at }) => {
        const r = al.cancel(at[0], null);
        if (!r.ok) throw fail(r.text, 409);
        return { ok: true, alarms: al.view() };
      },
    },
    {
      method: "PATCH", path: ID,
      run: ({ at, b }) => {
        al.patch(at[0], { pct: num(b.pct), cycles: num(b.cycles), ttlHours: num(b.ttlHours), at: typeof b.at === "string" ? b.at.slice(0, 40) : undefined });
        return { ok: true, alarms: al.view() };
      },
    },
  ];
}
