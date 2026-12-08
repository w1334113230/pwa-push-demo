const CACHE_NAME = 'pwa-push-demo-v2';
const APP_SHELL = [
  './',
  './index.html',
  './styles.css',
  './app.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/badge-72.png',
];

function assetUrl(relPath) {
  return new URL(relPath, self.registration.scope).href;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)))
      )
      .then(() => self.clients.claim())
  );
});

// Network-first for HTML/assets with cache fallback; never cache /api/
self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);

  if (request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }

  if (url.pathname.includes('/api/')) {
    return;
  }

  event.respondWith(
    fetch(request)
      .then((response) => {
        if (response.ok) {
          const copy = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        }
        return response;
      })
      .catch(() => caches.match(request))
  );
});

async function broadcastToClients(message) {
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage(message);
  }
}

// Receive Web Push messages from Push Service
self.addEventListener('push', (event) => {
  let data = {
    title: 'PWA 推送通知',
    body: '收到一条新的推送消息。',
    url: './?from=push',
    tag: 'pwa-push-demo',
    timestamp: Date.now(),
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    } catch {
      data.body = event.data.text();
    }
  }

  const options = {
    body: data.body,
    icon: assetUrl('./icons/icon-192.png'),
    badge: assetUrl('./icons/badge-72.png'),
    tag: data.tag,
    renotify: true,
    vibrate: [120, 60, 120],
    timestamp: data.timestamp,
    data: {
      url: data.url || './',
      receivedAt: Date.now(),
    },
    actions: [
      { action: 'open', title: '查看详情' },
      { action: 'dismiss', title: '忽略' },
    ],
  };

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(data.title, options),
      broadcastToClients({ type: 'PUSH_RECEIVED', payload: data }),
    ])
  );
});

// Handle user clicking on the notification or its action buttons
self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  if (event.action === 'dismiss') {
    event.waitUntil(
      broadcastToClients({
        type: 'NOTIFICATION_DISMISSED',
        title: event.notification.title,
      })
    );
    return;
  }

  const targetUrl = assetUrl(event.notification.data?.url || './');

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      for (const client of clientList) {
        if (client.url.startsWith(self.registration.scope) && 'focus' in client) {
          await client.focus();
          client.postMessage({
            type: 'NOTIFICATION_CLICKED',
            title: event.notification.title,
            url: targetUrl,
          });
          return;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});

// Trigger local SW notification (supports optional delay for static hosting / GitHub Pages)
self.addEventListener('message', (event) => {
  if (event.data?.type === 'LOCAL_NOTIFICATION') {
    const { title, body, url, tag, delaySeconds = 0 } = event.data.payload || {};
    const waitMs = Math.min(30, Math.max(0, Number(delaySeconds) || 0)) * 1000;

    const show = () =>
      self.registration.showNotification(title || '本地 Service Worker 通知', {
        body: body || '这是直接由 Service Worker 触发的本地测试通知。',
        icon: assetUrl('./icons/icon-192.png'),
        badge: assetUrl('./icons/badge-72.png'),
        tag: tag || 'pwa-local-demo',
        renotify: true,
        data: { url: url || './?from=local' },
        actions: [
          { action: 'open', title: '打开应用' },
          { action: 'dismiss', title: '关闭' },
        ],
      });

    event.waitUntil(
      waitMs > 0 ? new Promise((resolve) => setTimeout(resolve, waitMs)).then(show) : show()
    );
  }
});
