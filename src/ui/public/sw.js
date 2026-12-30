// Shows notifications while the app is closed. It keeps nothing for offline use.
addEventListener("install", () => skipWaiting());
addEventListener("activate", (event) => event.waitUntil(clients.claim()));

addEventListener("push", (event) => {
  let notice = {};
  try {
    notice = event.data.json();
  } catch {
    // Still shown: phones take the permission away from apps that get a push and show nothing.
  }
  const { title = "Bellhop", body = "Something needs you.", url = "/" } = notice;
  event.waitUntil(registration.showNotification(title, { body, tag: url, renotify: true, icon: "/icon-180.png", data: { url } }));
});

addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url } = event.notification.data;
  event.waitUntil(
    clients.matchAll({ type: "window", includeUncontrolled: true }).then(async ([open]) => {
      if (!open) return clients.openWindow(url);
      await open.focus();
      open.postMessage({ open: url });
    }),
  );
});
