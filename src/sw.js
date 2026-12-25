// ==========================================================================
// FilesHelper — Offline-First PWA Service Worker (built by vite-plugin-pwa)
// The precache list (content-hashed JS/CSS + public assets) is injected at
// build time into self.__WB_MANIFEST, so it can never get out of sync.
// ==========================================================================

import { precacheAndRoute, cleanupOutdatedCaches, createHandlerBoundToURL } from 'workbox-precaching';
import { NavigationRoute, registerRoute } from 'workbox-routing';
import { CacheFirst } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';

// Caches created by the hand-written v1.x worker ("fileshelper-v1.1.1", "fileshelper-v1.2.0", ...)
const LEGACY_CACHE_PREFIX = 'fileshelper-v';

self.addEventListener('install', (event) => {
  // Users still on the old hand-written worker are migrated right away.
  // Every later update waits until the user taps "Cập nhật" in the app.
  event.waitUntil(
    caches.keys().then((keys) => {
      if (keys.some((k) => k.startsWith(LEGACY_CACHE_PREFIX))) {
        return self.skipWaiting();
      }
      return undefined;
    })
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((k) => k.startsWith(LEGACY_CACHE_PREFIX)).map((k) => caches.delete(k))
      ))
      .then(() => self.clients.claim())
  );
});

// Sent by workbox-window when the user accepts the update prompt
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

cleanupOutdatedCaches();
precacheAndRoute(self.__WB_MANIFEST);

// On-demand lazy JS chunks & local WASM/workers (excluded from initial precache
// to keep PWA install size slim, then cached offline after first use).
registerRoute(
  ({ url, sameOrigin }) => sameOrigin && (
    /\/assets\/lazy-.*\.js$/.test(url.pathname) ||
    /\.wasm$/.test(url.pathname)
  ),
  new CacheFirst({
    cacheName: 'fh-lazy-chunks-v1',
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 40, maxAgeSeconds: 30 * 24 * 60 * 60 }),
    ],
  })
);

// On-demand OCR traineddata & FFmpeg single-thread WASM core from CDN
registerRoute(
  ({ url }) => (
    /\.traineddata(\.gz)?$/.test(url.pathname) ||
    /ffmpeg-core\.(js|wasm)$/.test(url.pathname) ||
    /tesseract-core.*\.wasm(\.js)?$/.test(url.pathname)
  ),
  new CacheFirst({
    cacheName: 'fh-wasm-models-v1',
    plugins: [
      new CacheableResponsePlugin({ statuses: [0, 200] }),
      new ExpirationPlugin({ maxEntries: 16, maxAgeSeconds: 45 * 24 * 60 * 60 }),
    ],
  })
);

// Single-page app: every navigation (including "#view=<id>" deep links) gets the cached shell
registerRoute(new NavigationRoute(createHandlerBoundToURL('index.html')));
