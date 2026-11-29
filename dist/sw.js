/* Feast Attendance — service worker (Fase 3+)
   - Precaches the app shell; static assets are cache-first, navigation is
     network-first so updates propagate without breaking offline.
   - POST requests (/api/rpc, /api/send-push) always go to the network.
   - Push messages: payload { title, body, icon, tag, route } delivered by the
     Cloudflare Worker in plaintext inside the push data; click opens the app
     at the hashed route (#/<route>). */
'use strict';

const VERSION = 'feast-v15';
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './favicon.svg',
  './icons/icon-32.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png'
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(VERSION)
      .then((c) => c.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== VERSION).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin) return;
  if (url.pathname === '/api' || url.pathname.startsWith('/api/')) return;

  if (req.mode === 'navigate') {
    e.respondWith(
      fetch(req)
        .then((res) => {
          const copy = res.clone();
          caches.open(VERSION).then((c) => c.put('./index.html', copy));
          return res;
        })
        .catch(() => caches.match('./index.html'))
    );
    return;
  }

  e.respondWith(
    caches.match(req).then((hit) => hit || fetch(req).then((res) => {
      const copy = res.clone();
      caches.open(VERSION).then((c) => c.put(req, copy));
      return res;
    }))
  );
});

self.addEventListener('push', (e) => {
  let data = {};
  try { data = e.data ? e.data.json() : {}; } catch (err) {}
  e.waitUntil((async () => {
    try {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const c of clients) c.postMessage({ type: 'push-received', payload: data });
    } catch (err) {}
    return self.registration.showNotification(data.title || 'Feast Attendance', {
      body: data.body || '',
      icon: data.icon || './icons/icon-192.png',
      badge: './icons/icon-192.png',
      tag: data.tag || 'feast',
      data: { route: data.route || 'dashboard' }
    });
  })());
});

self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const route = (e.notification.data && e.notification.data.route) || 'dashboard';
  const url = './#/' + route;
  e.waitUntil(
    clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
      for (const c of list) {
        if ('focus' in c) { c.navigate(url); return c.focus(); }
      }
      return clients.openWindow(url);
    })
  );
});

/* When the browser drops/rotates the subscription (expired key, permissions
   reset, etc.), re-subscribe here and tell open clients so the backend row is
   updated via /api/rpc savePushSubscription. VAPID key injected by build.mjs. */
self.addEventListener('subscriptionchange', (e) => {
  e.waitUntil((async () => {
    let sub = await self.registration.pushManager.getSubscription();
    if (!sub) {
      const key = 'BEwtydXnyDwW6FWZs4lnqW1A_oRx5SkBEU1HROKKR7V0OW4wt7Gxt7hCk-Yr9SVx4xiGF7SHyd-BV0am5bf41cc';
      if (key && key.length > 40 && !key.startsWith('__')) {
        try {
          const padded = key.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (key.length % 4)) % 4);
          const raw = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
          sub = await self.registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: raw });
        } catch (err) {}
      }
    }
    if (!sub) return;
    const j = sub.toJSON();
    const payload = {
      type: 'push-sub-changed',
      subscription: { endpoint: j.endpoint, keys: { p256dh: j.keys.p256dh, auth: j.keys.auth } }
    };
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const c of clients) c.postMessage(payload);
  })());
});
