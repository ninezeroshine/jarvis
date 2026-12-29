// Служебный скрипт панели, открытой издалека: показывает уведомление, когда она закрыта, и открывает разговор по касанию.
// Запросы страницы он не перехватывает и ничего не хранит. Что и когда сказать, решает ядро (core/news.ts, core/push.ts).
const pages = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });

self.addEventListener("push", (e) => e.waitUntil(show(e.data?.json())));

async function show(n) {
  if (!n?.title) return;
  // Панель перед глазами — событие видно в ней самой. Safari молчания не прощает: отберёт подписку, поэтому там показ всегда
  const apple = /iPhone|iPad|Macintosh/.test(self.navigator.userAgent) && !/Chrome|Firefox/.test(self.navigator.userAgent);
  if (n.kind !== "device" && !apple && (await pages()).some((c) => c.focused)) return;
  // Служба доставила то же событие второй раз: телефон не звенит заново
  const again = (await self.registration.getNotifications({ tag: n.href })).some((x) => x.data?.id === n.id);
  await self.registration.showNotification(n.title, {
    body: n.body ?? "",
    tag: n.href,
    renotify: !again,
    silent: again,
    requireInteraction: n.kind === "device",
    icon: "/auth/icon-192.png",
    badge: "/auth/badge.png",
    data: { id: n.id, href: n.href },
  });
}

self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  e.waitUntil(open(e.notification.data?.href ?? "#/"));
});

async function open(href) {
  const at = (await pages()).find((c) => !new URL(c.url).pathname.startsWith("/auth"));
  if (!at) return self.clients.openWindow("/" + href);
  await at.focus();
  at.postMessage({ href });
}
