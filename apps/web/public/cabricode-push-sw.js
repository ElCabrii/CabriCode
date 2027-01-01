// Shows what the CabriCode cloud pushes while the app is closed, and opens it. Only the hosted web app
// registers it, once someone turned push on. It answers no requests, so it cannot serve an old app.

/** `threadNotificationTag` of threadNotifications.ts, so that an alert of an open tab is replaced. */
const threadTag = ({ environmentId, threadId }) => {
  const key = `${environmentId}:${threadId}`;
  let hash = 0xcbf29ce484222325n;
  for (let index = 0; index < key.length; index += 1) {
    hash = ((hash ^ BigInt(key.charCodeAt(index))) * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return hash.toString(16).padStart(16, "0");
};

const openWindows = () => self.clients.matchAll({ type: "window", includeUncontrolled: true });
// It takes the permission away from apps that receive a push and show nothing.
const isSafari = /^((?!chrom|android).)*safari/i.test(self.navigator.userAgent);

const show = async ({ id, title, body, path, thread }) => {
  // The app itself tells about a thread while someone looks at it.
  if (thread && !isSafari && (await openWindows()).some(({ focused }) => focused)) return;
  await self.registration.showNotification(title, {
    body,
    tag: thread ? threadTag(thread) : id,
    renotify: true,
    icon: "/icon-192x192.png",
    data: { path },
  });
};

const open = async (path) => {
  const [window] = await openWindows();
  if (!window) return self.clients.openWindow(path);
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- a WindowClient takes none
  window.postMessage({ type: "cabricode:open", path });
  await window.focus();
};

self.addEventListener("push", (event) => {
  event.waitUntil(show(event.data.json()));
});
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(open(event.notification.data.path));
});
