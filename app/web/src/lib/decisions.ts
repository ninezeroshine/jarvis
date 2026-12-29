// Решения владельца на карточках запуска: ответ на карточку и отзыв разрешения «до конца запуска» (core/routes/decisions.ts).
import { act, post } from "./control.ts";

export const decide = (id: string, itemId: string, decision: Record<string, unknown>) =>
  act(() => post(`/api/runs/${id}/decide`, { itemId, decision }), "Решение не дошло");
export const revokeGrant = (id: string, tool: string) => act(() => post(`/api/runs/${id}/revoke`, { tool }), "Разрешение не отозвано");
