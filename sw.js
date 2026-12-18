// GigaChat — Service Worker mínimo y seguro.
// Estrategia: TODO va a la red (network-first). La caché solo guarda una
// copia de respaldo de la página principal para poder abrir la app sin
// conexión; NUNCA sirve versiones viejas habiendo red, y JAMÁS cachea
// /api/ ni peticiones que no sean GET.
const CACHE = 'gigachat-v1';

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE).then((cache) => cache.add('/')).catch(() => {})
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Solo GET pasa por aquí; el resto (POST a /api/chat, Supabase, etc.) va directo.
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Nunca interceptar la API ni dominios externos (Supabase, CDNs).
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  // Network-first: siempre intenta la red; la caché es solo respaldo offline.
  event.respondWith(
    fetch(req)
      .then((res) => {
        if (req.mode === 'navigate' && res && res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((cache) => cache.put('/', copy)).catch(() => {});
        }
        return res;
      })
      .catch(() => {
        if (req.mode === 'navigate') return caches.match('/');
        return caches.match(req);
      })
  );
});
