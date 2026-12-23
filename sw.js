// Jardilab : application installable, usage hors ligne limité
const C = 'jardilab-v6';
const LIBS = ['https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2.45.4/dist/umd/supabase.js',
  'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.css', 'https://cdn.jsdelivr.net/npm/leaflet@1.9.4/dist/leaflet.js'];
const put = (r, res) => { if (res.ok && res.status === 200) { const cp = res.clone(); caches.open(C).then(c => c.put(r, cp)).catch(() => {}); } return res; };
self.addEventListener('install', e => {
  // un fichier manquant ne doit jamais empêcher l'installation
  const F = ['/', '/i18n.js', '/i18n-de.js', '/i18n-it.js', '/outfit-400.woff', '/outfit-700.woff', '/icon-192.png', '/badge-96.png', '/manifest.webmanifest', ...LIBS];
  e.waitUntil(caches.open(C).then(c => Promise.all(F.map(f => c.add(f).catch(() => {})))).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(k => Promise.all(k.filter(x => x !== C).map(x => caches.delete(x)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', e => {
  const r = e.request;
  if (r.method !== 'GET') return;
  const u = new URL(r.url);
  if (u.origin === location.origin) {
    // le site : réseau d'abord, copie locale si hors ligne
    e.respondWith(fetch(r).then(res => put(r, res))
      .catch(() => caches.match(r, { ignoreSearch: r.mode === 'navigate' }).then(m => m || (r.mode === 'navigate' ? caches.match('/') : Response.error()))));
    return;
  }
  if (/jsdelivr|wmts\.geo\.admin/.test(u.host)) {
    // bibliothèques, cartes, polices : copie locale d'abord
    // demandé en mode « cors » pour ne jamais garder une réponse en erreur
    e.respondWith(caches.match(r.url).then(m => m || fetch(r.url, { mode: 'cors', credentials: 'omit' }).then(res => put(r.url, res)).catch(() => fetch(r))));
  }
  // Supabase, Open-Meteo et l'IA ne sont jamais mis en cache
});

// Notifications push : le message du jour est récupéré chez Jardilab (le push lui-même est vide)
const FN = 'https://cxpdbndlgfrqnyndtsam.supabase.co/functions/v1/reminders';
async function sha(t) {
  const b = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('').slice(0, 32);
}
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    let t = 'Jardilab', b = 'Des soins sont à faire au jardin aujourd\'hui.';
    try {
      const sub = await self.registration.pushManager.getSubscription();
      if (sub) {
        const r = await fetch(FN + '?m=' + await sha(sub.endpoint));
        if (r.ok) { const j = await r.json(); if (j.t) t = j.t; if (j.b) b = j.b; }
      }
    } catch (_) {}
    await self.registration.showNotification(t, { body: b, icon: '/icon-192.png', badge: '/badge-96.png', tag: 'jardilab-rappel' });
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(l => {
    for (const c of l) if ('focus' in c) return c.focus();
    return self.clients.openWindow('/');
  }));
});
