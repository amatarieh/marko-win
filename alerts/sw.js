// Show a Web Push message even when the page is closed.

self.addEventListener("install", function (event) {
  self.skipWaiting();
});

self.addEventListener("activate", function (event) {
  event.waitUntil(self.clients.claim());
});

self.addEventListener("push", function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = { title: "alerts.marko.win", body: event.data ? event.data.text() : "new alert" };
  }
  var title = data.title || "alerts.marko.win";
  var body = data.body || "new alert";
  var url = data.url || "https://alerts.marko.win/";
  var tag = [data.kind || "alert", data.service || "", data.time || ""].join("-");
  event.waitUntil(self.registration.showNotification(title, {
    body: body,
    icon: "/favicon.svg",
    badge: "/favicon-32.png",
    tag: tag,
    renotify: true,
    data: { url: url },
  }));
});

self.addEventListener("notificationclick", function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || "https://alerts.marko.win/";
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then(function (list) {
    for (var index = 0; index < list.length; index += 1) {
      if (list[index].url === url && "focus" in list[index]) return list[index].focus();
    }
    if (self.clients.openWindow) return self.clients.openWindow(url);
    return null;
  }));
});
