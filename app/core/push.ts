// Уведомления на устройство с закрытой панелью: Web Push. Ядро шифрует текст ключом браузера и отдаёт службе его
// производителя, та будит телефон. Адрес доставки называет браузер, поэтому годится только https из списка ниже: иначе вошедшее
// устройство заставило бы домашний компьютер стучаться куда угодно. Подписки лежат в устройстве (core/remote/login.ts), что и
// когда сказать, решает core/news.ts. Правила — docs/boundaries/remote.md.
import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { fail, failCode } from "./errors.ts";
import { str } from "./http.ts";
import { NEWS_KINDS, type News, type NewsKind } from "./news.ts";
import type { Login } from "./remote/login.ts";
import type { PushSub } from "./remote/store.ts";

/**
 * Службы доставки. С точки — любой поддомен: Apple и Microsoft имя сервера меняют и просят не закреплять.
 * Google (Chrome, Android): константа kPushMessagingGcmEndpoint в исходниках Chromium.
 * Mozilla: https://mozilla-services.github.io/autopush-rs/http.html
 * Apple: https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers
 * Microsoft (Edge): https://learn.microsoft.com/windows/apps/design/shell/tiles-and-notifications/windows-push-notification-services--wns--overview
 */
export const PUSH_HOSTS = ["fcm.googleapis.com", "updates.push.services.mozilla.com", ".push.apple.com", ".notify.windows.com"] as const;

type Lib = Pick<typeof import("web-push"), "sendNotification" | "generateVAPIDKeys">;

export interface PushDeps {
  login: Pick<Login, "subscriptions" | "pushOf" | "setPush" | "dropPush" | "pushKeys">;
  /** Пакет доставки; в проверках и на стенде — подменный. Грузится, когда уведомления понадобились. */
  lib?: () => Promise<Lib>;
  /** Паузы перед повтором, мс; в проверках меньше. */
  again?: readonly number[];
}

/** Кто отвечает за отправителя: службы требуют ссылку или почту. Адрес панели и почта владельца им ни к чему. */
const SUBJECT = "https://example.com/";
/** Телефон был выключен дольше — новость уже не новость. */
const TTL = 24 * 3600;
const TIMEOUT = 15e3;

/** Адрес доставки из браузера: https, служба из списка, без порта и имени пользователя. */
export function pushEndpoint(raw: unknown): string {
  const u = URL.parse(str(raw, 2000));
  if (u?.protocol !== "https:" || u.port || u.username || u.password || !PUSH_HOSTS.some((h) => (h.startsWith(".") ? u.hostname.endsWith(h) : u.hostname === h)))
    throw fail("Этот браузер получает уведомления через службу, которой Jarvis не знает. Открой панель в Chrome, Edge, Firefox или Safari");
  return u.href;
}
const key = (raw: unknown, bytes: number): string => {
  const s = str(raw, 200);
  if (!/^[\w-]+=*$/.test(s) || Buffer.from(s, "base64url").length !== bytes) throw fail("Браузер прислал негодный ключ уведомлений: обнови страницу и включи ещё раз");
  return s;
};
const kindsOf = (raw: unknown): NewsKind[] => {
  if (!Array.isArray(raw)) throw fail("Не указано, о чём сообщать");
  return NEWS_KINDS.filter((k) => raw.includes(k));
};

export class Push {
  private readonly d: PushDeps;

  constructor(d: PushDeps) {
    this.d = d;
  }

  private lib(): Promise<Lib> {
    return (this.d.lib ?? (() => import("web-push")))().catch(() => {
      throw fail("Не установлен пакет уведомлений: дома выполни npm run deps:next и перезапусти Jarvis", 500);
    });
  }

  /**
   * Настройка этого браузера. can — вошли устройством, а не паролем, или уведомления здесь уже включены; key — чем браузеру
   * подписаться; kinds — о чём сообщаем, null — выключено.
   */
  async view(session: string): Promise<{ can: boolean; key: string | null; kinds: string[] | null }> {
    const p = this.d.login.pushOf(session);
    if (p === null) return { can: false, key: null, kinds: null };
    const { generateVAPIDKeys } = await this.lib();
    return { can: true, key: this.d.login.pushKeys(generateVAPIDKeys).publicKey, kinds: p?.kinds ?? null };
  }

  /**
   * Включить в этом браузере или сменить галочки. Новая подписка сначала проверяется настоящим уведомлением: не приняла служба —
   * не включено, прежняя остаётся, и владелец узнаёт об этом сейчас, а не по молчанию в нужный час.
   */
  async set(session: string, b: Record<string, unknown>): Promise<void> {
    const kinds = kindsOf(b.kinds), was = this.d.login.pushOf(session);
    if (b.sub === undefined) {
      if (!was) throw fail("Уведомления в этом браузере выключены: включи их заново", 409);
      return this.d.login.setPush(session, { ...was, kinds });
    }
    const raw = (b.sub ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
    const sub = { endpoint: pushEndpoint(raw.endpoint), p256dh: key(raw.keys?.p256dh, 65), auth: key(raw.keys?.auth, 16), kinds };
    // Входу паролем отказывает setPush: проверять ему нечего
    if (was !== null && was?.endpoint !== sub.endpoint)
      try {
        await this.post(sub, { id: crypto.randomUUID(), kind: "device", title: "Уведомления включены", href: "#/settings/notify" });
      } catch (e) {
        if (failCode(e)) throw e;
        throw fail(`Служба уведомлений не приняла это устройство (${reason(e)}): попробуй включить ещё раз`, 502);
      }
    this.d.login.setPush(session, sub);
  }

  off(session: string): void {
    this.d.login.setPush(session, null);
  }

  /** Вход этих браузеров вышел по сроку, и подписки уже нет: последнее уведомление говорит, почему стало тихо. */
  bye(subs: readonly PushSub[]): void {
    for (const p of subs)
      void this.deliver(p, { id: crypto.randomUUID(), kind: "device", title: "Уведомления выключены", body: "Вход на этом устройстве вышел по сроку. Войди и включи их снова", href: "#/settings/notify" });
  }

  /** Разослать новость тем, кто её выбрал. Не ждёт и не бросает: молчащая служба ядру не помеха. */
  send(n: News): void {
    for (const p of this.d.login.subscriptions) if (n.kind === "device" || p.kinds.includes(n.kind)) void this.deliver(p, n);
  }

  /** Подписки больше нет — забыть её. Сеть или служба дали сбой — ещё две попытки: телефон повтора по id не заметит. */
  private async deliver(p: PushSub, n: News): Promise<void> {
    for (const wait of [...(this.d.again ?? [5e3, 60e3]), null]) {
      try {
        return await this.post(p, n);
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) return this.d.login.dropPush(p.endpoint);
        if (wait === null || (code && code < 500 && code !== 429)) return console.error("[push] уведомление не ушло:", reason(e));
        await pause(wait, undefined, { ref: false });
        // За паузу устройство могли отключить
        if (!this.d.login.subscriptions.some((x) => x.endpoint === p.endpoint)) return;
      }
    }
  }

  private async post(p: Omit<PushSub, "mark">, n: News): Promise<void> {
    const { sendNotification, generateVAPIDKeys } = await this.lib();
    await sendNotification({ endpoint: p.endpoint, keys: { p256dh: p.p256dh, auth: p.auth } }, JSON.stringify(n), {
      vapidDetails: { subject: SUBJECT, ...this.d.login.pushKeys(generateVAPIDKeys) },
      TTL, timeout: TIMEOUT, urgency: n.kind === "done" ? "normal" : "high",
      // Телефон был без связи: из нескольких новостей об одном разговоре дойдёт последняя
      topic: createHash("sha256").update(n.href).digest("base64url").slice(0, 32),
    });
  }
}

/** Причина без адреса доставки: он сам по себе пропуск к этому телефону. */
const reason = (e: unknown): string => {
  const { statusCode, code } = e as { statusCode?: number; code?: string };
  return statusCode ? `ответ ${statusCode}` : (code ?? "нет связи");
};
