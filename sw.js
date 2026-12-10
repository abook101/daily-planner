// Service worker: saves the app's files on the phone so it opens without internet.
// IMPORTANT: when you change any file, bump CACHE_VERSION so phones get the new copy.
const CACHE_VERSION = "planner-v30";
importScripts("js/notify-text.js");   // the words on notifications (self.PlannerNotifyText)

const FILES = [
  "./",
  "index.html",
  "css/styles.css",
  "js/store.js",
  "js/plan.js",
  "js/calendar.js",
  "js/today.js",
  "js/sync.js",
  "js/settings.js",
  "js/reminders.js",
  "js/calendar-ui.js",
  "js/notify.js",
  "js/notify-text.js",
  "js/notify-ui.js",
  "js/app.js",
  "manifest.webmanifest",
  "icons/icon.svg",
  "icons/icon-192.png",
  "icons/icon-512.png",
  "icons/apple-touch-icon.png",
];

// First install: download and store every file. cache: "reload" skips the
// browser's own short-term cache, so a new version never stores old files.
self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_VERSION)
      .then((cache) => cache.addAll(FILES.map((f) => new Request(f, { cache: "reload" }))))
  );
  self.skipWaiting();
});

// New version: delete old stored copies.
self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_VERSION).map((k) => caches.delete(k)))
    )
  );
  self.clients.claim();
});

// The app's own files: try the internet first (so updates show at once), and use
// the stored copy when offline or if the internet takes over 4 seconds.
// Other addresses (the laptop sync) are not touched.
const NETWORK_WAIT_MS = 4000;

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET" || new URL(req.url).origin !== self.location.origin) return;
  event.respondWith(networkFirst(req));
});

async function networkFirst(req) {
  const cache = await caches.open(CACHE_VERSION);
  const fromNetwork = fetch(req, { cache: "no-cache" }).then((res) => {
    if (res.ok) cache.put(req, res.clone());
    return res;
  });
  const timeout = new Promise((resolve) => setTimeout(resolve, NETWORK_WAIT_MS, null));
  try {
    const res = await Promise.race([fromNetwork, timeout]);
    if (res) return res;
  } catch (e) { /* offline: use the stored copy */ }
  const hit = await cache.match(req, { ignoreSearch: true });
  return hit || fromNetwork;
}

// ---------- Notifications ----------
// The push "ring" from the Worker carries no text. We ask the Worker what to show
// (address + key were saved in this cache by the app), then show it. iPhone insists
// that every ring shows something, so if the Worker can't be reached (or has nothing
// left) we use the app's own copy of the upcoming events to name what just came due.
// The wording (one notification naming reminder / study block / chores) is in js/notify-text.js.
self.addEventListener("push", (event) => {
  event.waitUntil(showPending());
});

async function showPending() {
  const NT = self.PlannerNotifyText;
  let items = [], cache = null;
  try {
    cache = await caches.open("planner-push-config");
    const saved = await cache.match("push-config");
    const cfg = saved ? await saved.json() : null;
    if (cfg) {
      const res = await fetch(cfg.url + "/pending", { headers: { Authorization: "Bearer " + cfg.key }, cache: "no-store" });
      if (res.ok) items = (await res.json()).items || [];
    }
  } catch (e) { /* fall through to the app's own copy */ }
  if (!items.length) {
    try {
      const copy = cache && await cache.match("push-events");
      if (copy) items = NT.dueFromSaved(await copy.json(), Date.now());
    } catch (e) { /* fall through to the plain note */ }
  }
  await Promise.all(NT.describe(items).map((i) => self.registration.showNotification(i.title, {
    body: i.body, tag: i.tag || undefined, icon: "icons/icon-192.png", data: { url: "./" },
  })));
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((wins) => {
      for (const w of wins) { if ("focus" in w) return w.focus(); }
      return self.clients.openWindow("./");
    })
  );
});
