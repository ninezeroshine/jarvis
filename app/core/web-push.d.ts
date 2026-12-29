// Пакет web-push своих типов не несёт. Здесь — только то, чем пользуется core/push.ts.
declare module "web-push" {
  export interface SendOptions {
    vapidDetails: { subject: string; publicKey: string; privateKey: string };
    /** Сколько секунд служба хранит сообщение для выключенного телефона. */
    TTL?: number;
    urgency?: "very-low" | "low" | "normal" | "high";
    /** Недоставленное с той же темой служба заменяет новым. */
    topic?: string;
    timeout?: number;
  }
  /** Ответ службы не 2xx — исключение WebPushError со statusCode. Перенаправлений пакет не выполняет. */
  export function sendNotification(to: { endpoint: string; keys: { p256dh: string; auth: string } }, payload: string, options: SendOptions): Promise<{ statusCode: number }>;
  export function generateVAPIDKeys(): { publicKey: string; privateKey: string };
}
