// Notification-only worker. No fetch handler and no cached WAK pages or staff data.
self.addEventListener("install", event => event.waitUntil(self.skipWaiting()));
self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));
self.addEventListener("push", event => {
  let message = {};
  try { message = event.data?.json() || {}; } catch { /* show a generic alert */ }
  const id = typeof message.id === "string" && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(message.id)
    ? message.id : "";
  event.waitUntil(self.registration.showNotification("WAK · Roster", {
    body: message.event === "published" ? "Your roster is ready. Tap to view." : "Your roster changed. Tap to review.",
    tag: "roster-" + id, data: { id }, icon: "/icon-192.png",
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const id = event.notification.data?.id;
  event.waitUntil(self.clients.openWindow("/staff/my-roster" + (id ? "?notice=" + encodeURIComponent(id) : "")));
});
