/* Offline support. Caches the app's own files only; it never touches your saved data
   and never caches anything from Supabase.
   Bump VERSION whenever any cached file changes, so installed copies pick up the update. */
'use strict';

const PREFIX = 'project2027-';
const VERSION = `${PREFIX}v13`;
const SHELL = [
  './', 'styles.css', 'config.js', 'goals.js', 'ideas.js', 'sync.js', 'photos.js', 'app.js', 'manifest.json', 'vendor/supabase.js',
  'icons/icon-180.png', 'icons/icon-192.png', 'icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(VERSION).then((cache) => cache.addAll(SHELL.map((url) => new Request(url, { cache: 'reload' })))));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key.startsWith(PREFIX) && key !== VERSION).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

// The page asks a waiting update to take over when the user taps "Reload".
self.addEventListener('message', (event) => {
  if (event.data === 'skipWaiting') self.skipWaiting();
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  const url = new URL(request.url);
  const scope = new URL(self.registration.scope);
  if (request.method !== 'GET' || url.origin !== scope.origin || !url.pathname.startsWith(scope.pathname)) return;
  const path = url.pathname.slice(scope.pathname.length);
  if (/^(auth|rest|realtime|storage|functions)\/v1\//.test(path)) return; // sync traffic is never cached

  // Settings for sync: take the newest copy when online, the last one seen when not.
  if (path === 'config.js') {
    event.respondWith(caches.open(VERSION).then((cache) => fetch(request.url, { cache: 'no-store', signal: AbortSignal.timeout(3000) })
      .then((response) => {
        if (!response.ok) throw new Error('config unavailable');
        cache.put('config.js', response.clone());
        return response;
      })
      .catch(() => cache.match('config.js'))));
    return;
  }
  const isApp = request.mode === 'navigate' && (path === '' || path === 'index.html');
  event.respondWith(caches.open(VERSION)
    .then((cache) => cache.match(isApp ? './' : request, { ignoreSearch: true }))
    .then((cached) => cached || fetch(request)));
});
