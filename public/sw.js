// EGMT Schedule Service Worker
const CACHE_NAME = 'egmt-schedule-v1';

self.addEventListener('install', (event) => {
  // Activate immediately without waiting for existing tabs to close
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    }).then(() => self.clients.claim())
  );
});

// Handle incoming Web Push notifications from a server
self.addEventListener('push', (event) => {
  let data = {
    title: 'Work Schedule Alert',
    body: 'You have an upcoming shift or scheduled task.',
    icon: '/icon.svg',
    badge: '/icon.svg',
    tag: 'egmt-schedule-push',
    data: { url: '/' },
  };

  if (event.data) {
    try {
      const parsed = event.data.json();
      data = { ...data, ...parsed };
    } catch {
      data.body = event.data.text() || data.body;
    }
  }

  const options = {
    body: data.body,
    icon: data.icon || '/icon.svg',
    badge: data.badge || '/icon.svg',
    tag: data.tag || 'egmt-notification',
    data: data.data || { url: '/' },
    vibrate: [200, 100, 200],
  };

  event.waitUntil(self.registration.showNotification(data.title, options));
});

// Handle user clicking on a notification
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = event.notification.data?.url || '/';
  let swapRequestId = event.notification.data?.id;
  if (!swapRequestId && targetUrl) {
    try {
      swapRequestId = new URL(targetUrl, self.location.origin).searchParams.get('swapRequestId');
    } catch {
      // Ignore invalid URL
    }
  }

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clientList) => {
      // Focus existing window if available and notify it to open the swap preview
      for (const client of clientList) {
        if ('focus' in client) {
          await client.focus();
          if (swapRequestId) {
            client.postMessage({ type: 'OPEN_SWAP_REQUEST', id: swapRequestId, url: targetUrl });
          }
          return client;
        }
      }
      // Otherwise open new window at the deep-link URL
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
    })
  );
});

// Handle direct messages from the application
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SHOW_NOTIFICATION') {
    const { title, options } = event.data;
    self.registration.showNotification(title || 'Work Schedule', {
      icon: '/icon.svg',
      badge: '/icon.svg',
      vibrate: [200, 100, 200],
      ...options,
    });
  }
});
