const CACHE_NAME = "maimai-score-hub-app-v6";
const CDN_ORIGIN = "https://cdn.maiscorehub.bakapiano.com";
const APP_SHELL_URLS = [
  "/",
  "/index.html",
  "/manifest.webmanifest",
  "/favicon.png",
  "/favicon.webp",
  "/pwa-192x192.png",
  "/pwa-512x512.png",
  "/avatar-placeholder.svg",
];

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL_URLS)),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  const isSameOrigin = url.origin === self.location.origin;
  const isCdnStaticAsset =
    url.origin === CDN_ORIGIN && url.pathname.startsWith("/assets/");
  if (!isSameOrigin && !isCdnStaticAsset) return;
  if (url.pathname.startsWith("/api/")) return;
  if (url.pathname === "/admin" || url.pathname.startsWith("/admin/")) return;
  if (url.pathname === "/grafana" || url.pathname.startsWith("/grafana/")) return;
  // Revocable profile cards must always revalidate at the backend.
  // Never cache an SVG here or use it as the navigation app-shell fallback.
  if (url.pathname.startsWith("/stats/")) return;
  if (url.pathname.startsWith("/maimai-mobile/img/")) return;

  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((response) => {
          if (response.ok && !response.redirected) {
            const responseCopy = response.clone();
            caches
              .open(CACHE_NAME)
              .then((cache) => cache.put("/index.html", responseCopy));
          }
          return response;
        })
        .catch(() => caches.match("/index.html")),
    );
    return;
  }

  const shouldCache =
    url.pathname.startsWith("/assets/") ||
    ["font", "image", "manifest", "script", "style"].includes(
      request.destination,
    );

  if (!shouldCache) return;

  event.respondWith(
    caches.match(request).then((cachedResponse) => {
      if (cachedResponse) return cachedResponse;

      const cacheIfOk = (response) => {
        if (response.ok) {
          const responseCopy = response.clone();
          caches
            .open(CACHE_NAME)
            .then((cache) => cache.put(request, responseCopy));
        }
        return response;
      };

      // Strip the origin-fallback response.url so ES modules keep request.url
      // (CDN origin) as import.meta.url / module base URL. Otherwise Chromium
      // resolves relative ./chunk.js imports against the origin URL, re-imports
      // ./index-*.js under a second module map key, evaluates index-*.js twice,
      // splits React Context identities (useAuth outside AuthProvider), and
      // mounts two React roots on #root (NotFoundError: removeChild).
      const stripFallbackResponseUrl = (response) => {
        if (!response.ok) return response;
        return new Response(response.body, {
          status: response.status,
          statusText: response.statusText,
          headers: new Headers(response.headers),
        });
      };

      const fetchOriginFallback = () =>
        fetch(new Request(`${self.location.origin}${url.pathname}${url.search}`))
          .then(stripFallbackResponseUrl)
          .then(cacheIfOk);

      return fetch(request)
        .then((response) => {
          if (response.ok || !isCdnStaticAsset) {
            return cacheIfOk(response);
          }
          return fetchOriginFallback();
        })
        .catch((err) => {
          if (isCdnStaticAsset) {
            return fetchOriginFallback();
          }
          throw err;
        });
    }),
  );
});
